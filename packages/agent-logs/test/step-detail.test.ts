// `readStepDetail` on a Claude Code line that holds several tool calls, and a line that holds
// several results. Your logs hold thousands of such lines; the
// fixtures hold none, so this file builds two.

import { describe, expect, it } from 'vitest'

import { claudeSessionFile } from '../src/assemble/claude.js'
import type { StepSource } from '../src/assemble/run-assembler.js'
import { readStepDetail } from '../src/assemble/step-detail.js'
import { absPath, instant, sourceId } from '../src/primitives.js'
import { memoryFileAccess } from './memory-file-access.js'

const ROOT = absPath('/home/dev/.claude/projects')
const SESSION = '00000000-0000-4000-8000-000000000901'
const RELATIVE = `-home-dev-projects-two/${SESSION}.jsonl`
const PATH = absPath(`${ROOT}/${RELATIVE}`)

const base = { parentUuid: null, isSidechain: false, userType: 'external', cwd: '/home/dev/projects/two', sessionId: SESSION, version: '2.9.0', entrypoint: 'cli' }
const LINES = [
  { ...base, uuid: 'u1', timestamp: '2026-11-20T09:00:00.000Z', type: 'user', message: { role: 'user', content: 'fix the two files' } },
  {
    ...base,
    uuid: 'u2',
    timestamp: '2026-11-20T09:00:05.000Z',
    type: 'assistant',
    requestId: 'req_1',
    message: {
      model: 'claude-opus-5',
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/home/dev/projects/two/a.ts' } },
        { type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: '/home/dev/projects/two/b.ts', old_string: 'const b = 1', new_string: 'const b = 2' } },
      ],
      usage: { input_tokens: 3, output_tokens: 40 },
    },
  },
  {
    ...base,
    uuid: 'u3',
    timestamp: '2026-11-20T09:00:07.000Z',
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'first output: é and 漢' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'second output' },
      ],
    },
  },
].map((o) => JSON.stringify(o))

/** Each line's byte range in the file. */
function rangesOf(lines: readonly string[]): { offset: number; length: number }[] {
  const out: { offset: number; length: number }[] = []
  let offset = 0
  for (const line of lines) {
    const length = new TextEncoder().encode(line).length
    out.push({ offset, length })
    offset += length + 1
  }
  return out
}

describe('readStepDetail on lines with several calls and several results', () => {
  it("takes each step's own result from a line holding two, and its own call from a line holding two", async () => {
    const files = memoryFileAccess()
    files.put(PATH, `${LINES.join('\n')}\n`)
    const session = await claudeSessionFile(files, ROOT, RELATIVE, sourceId('claude-test'), instant(0))
    if (session === null) throw new Error('no session file')
    const [, call, result] = rangesOf(LINES)
    if (call === undefined || result === undefined) throw new Error('no ranges')
    const source = (callId: string): StepSource => ({ runner: 'claude_code', callId, session, call: { path: PATH, ...call }, result: { path: PATH, ...result } })

    expect(await readStepDetail(files, source('toolu_1'))).toEqual({ output: 'first output: é and 漢', diff: null, cut: false })
    const second = await readStepDetail(files, source('toolu_2'))
    expect(second?.output).toBe('second output')
    expect(second?.diff).toBe('--- /home/dev/projects/two/b.ts\n+++ /home/dev/projects/two/b.ts\n-const b = 1\n+const b = 2')
    // A call the line does not hold: the file was written over since the run opened.
    expect(await readStepDetail(files, source('toolu_9'))).toBeNull()
  })

  it('returns an output whole past the 400 characters a record keeps, and cuts one past 256 KB', async () => {
    for (const [size, cut] of [[1000, false], [300 * 1024, true]] as const) {
      const lines = [...LINES]
      lines[2] = (LINES[2] ?? '').replace('second output', 'y'.repeat(size))
      const files = memoryFileAccess()
      files.put(PATH, `${lines.join('\n')}\n`)
      const session = await claudeSessionFile(files, ROOT, RELATIVE, sourceId('claude-test'), instant(0))
      if (session === null) throw new Error('no session file')
      const [, call, result] = rangesOf(lines)
      if (call === undefined || result === undefined) throw new Error('no ranges')
      const detail = await readStepDetail(files, { runner: 'claude_code', callId: 'toolu_2', session, call: { path: PATH, ...call }, result: { path: PATH, ...result } })
      expect(detail?.cut, String(size)).toBe(cut)
      expect(detail?.output?.length, String(size)).toBe(Math.min(size, 256 * 1024))
    }
  })
})
