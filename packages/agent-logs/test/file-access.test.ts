import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { readClaudeHeadFile } from '../src/claude-head.js'
import { readCodexHeadFile } from '../src/codex-head.js'
import { codexSessionFilesOf, codexSessionsReader } from '../src/codex-sessions.js'
import { CoreError, FileAccessError } from '../src/errors.js'
import type { FileAccess } from '../src/file-access.js'
import { readLines } from '../src/file-access.js'
import { ABSENT, readFact } from '../src/head.js'
import { nodeFileAccess } from '../src/node/file-access-node.js'
import type { AbsPath } from '../src/primitives.js'
import { absPath, instant, joinPath } from '../src/primitives.js'
import { tauriFileAccess } from '../src/tauri/file-access.js'
import { TranscriptMeter } from '../src/transcript.js'
import { T0, reading } from './codex-lines.js'
import { memoryFileAccess } from './memory-file-access.js'
import { fakeTauriFs } from './tauri-fs-fake.js'

const tempDirs: string[] = []

async function makeTempRoot(): Promise<AbsPath> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-logs-file-access-'))
  tempDirs.push(dir)
  return absPath(dir)
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/* ---------------------------------------------------------- path & errors -- */

describe('joinPath', () => {
  it('joins POSIX paths and handles trailing slashes', () => {
    expect(joinPath(absPath('/'), 'home', 'dev')).toBe('/home/dev')
    expect(joinPath(absPath('/home/dev/'), 'projects', 'app')).toBe('/home/dev/projects/app')
    expect(joinPath(absPath('/home/dev'), 'a/b/c.jsonl')).toBe('/home/dev/a/b/c.jsonl')
    expect(joinPath(absPath('/home/dev'), '', '.', 'notes.md')).toBe('/home/dev/notes.md')
    expect(joinPath(absPath('/home/dev'))).toBe('/home/dev')
  })

  it('keeps Windows backslash and forward-slash separators', () => {
    expect(joinPath(absPath('C:\\Users\\dev'), 'sub/file.jsonl')).toBe(
      'C:\\Users\\dev\\sub\\file.jsonl',
    )
    expect(joinPath(absPath('C:\\'), 'Users', 'dev')).toBe('C:\\Users\\dev')
    expect(joinPath(absPath('C:/Users/dev'), 'sub\\file.jsonl')).toBe('C:/Users/dev/sub/file.jsonl')
  })

  it('keeps UNC backslash separators', () => {
    expect(joinPath(absPath('\\\\wsl.localhost\\Ubuntu\\home'), 'dev/app')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app',
    )
  })
})

describe('FileAccessError', () => {
  it('constructs typed errors for every reason', () => {
    const target = absPath('/home/dev/missing.jsonl')
    const cases = [
      [FileAccessError.notFound(target), 'not-found'],
      [FileAccessError.permissionDenied(target), 'permission-denied'],
      [FileAccessError.notAFile(target), 'not-a-file'],
      [FileAccessError.notADirectory(target), 'not-a-directory'],
      [FileAccessError.io(target, 'disk fault'), 'io'],
    ] as const

    for (const [err, reason] of cases) {
      expect(err).toBeInstanceOf(Error)
      expect(err).toBeInstanceOf(CoreError)
      expect(err).toBeInstanceOf(FileAccessError)
      expect(err.kind).toBe('file-access')
      expect(err.reason).toBe(reason)
      expect(err.path).toBe(target)
    }
    expect(FileAccessError.of('io', target, 'boom').message).toContain('boom')
  })
})

/* ------------------------------------------- shared FileAccess contract -- */

interface AdapterHarness {
  readonly files: FileAccess
  readonly root: AbsPath
  readonly put: (rel: string, content: string | Uint8Array) => Promise<AbsPath>
  readonly append: (rel: string, content: string | Uint8Array) => Promise<AbsPath>
  readonly mkdir: (rel: string) => Promise<AbsPath>
}

async function createHarness(kind: 'memory' | 'node' | 'tauri'): Promise<AdapterHarness> {
  if (kind === 'memory') {
    const mem = memoryFileAccess()
    const root = absPath('/mem-root')
    mem.mkdir(root)
    return {
      files: mem,
      root,
      put: (rel, content) => {
        const p = joinPath(root, rel)
        mem.put(p, content)
        return Promise.resolve(p)
      },
      append: (rel, content) => {
        const p = joinPath(root, rel)
        mem.append(p, content)
        return Promise.resolve(p)
      },
      mkdir: (rel) => {
        const p = joinPath(root, rel)
        mem.mkdir(p)
        return Promise.resolve(p)
      },
    }
  }

  const files = kind === 'tauri' ? tauriFileAccess(fakeTauriFs()) : nodeFileAccess()
  const root = await makeTempRoot()
  return {
    files,
    root,
    put: async (rel, content) => {
      const p = joinPath(root, rel)
      await mkdir(joinPath(p, '..').replace(/\/[^/]+\/\.\.$/, ''), { recursive: true }).catch(
        () => undefined,
      )
      const parent = p.slice(0, p.lastIndexOf('/'))
      await mkdir(parent, { recursive: true })
      await writeFile(p, content)
      return p
    },
    append: async (rel, content) => {
      const p = joinPath(root, rel)
      await appendFile(p, content)
      return p
    },
    mkdir: async (rel) => {
      const p = joinPath(root, rel)
      await mkdir(p, { recursive: true })
      return p
    },
  }
}

describe.each(['memory', 'node', 'tauri'] as const)('FileAccess contract (%s)', (kind) => {
  it('stats files, directories, and missing paths', async () => {
    const h = await createHarness(kind)
    const filePath = await h.put('a.txt', 'hello')
    const dirPath = await h.mkdir('sub')

    const fileStat = await h.files.stat(filePath)
    expect(fileStat).not.toBeNull()
    expect(fileStat?.sizeBytes).toBe(5)
    expect(fileStat?.isDirectory).toBe(false)
    expect(Number.isInteger(fileStat?.mtimeMs)).toBe(true)

    const dirStat = await h.files.stat(dirPath)
    expect(dirStat?.isDirectory).toBe(true)

    expect(await h.files.stat(joinPath(h.root, 'missing.txt'))).toBeNull()
    expect(await h.files.stat(joinPath(filePath, 'under-file'))).toBeNull()
  })

  it('lists directory entries and throws typed errors for missing or non-dir targets', async () => {
    const h = await createHarness(kind)
    const filePath = await h.put('one.jsonl', '{}\n')
    await h.mkdir('nested')
    await h.put('nested/two.jsonl', '{}\n')

    const entries = await h.files.list(h.root)
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
    expect(sorted).toEqual([
      { name: 'nested', isDirectory: true },
      { name: 'one.jsonl', isDirectory: false },
    ])

    await expect(h.files.list(joinPath(h.root, 'nope'))).rejects.toMatchObject({
      kind: 'file-access',
      reason: 'not-found',
    })
    await expect(h.files.list(filePath)).rejects.toMatchObject({
      kind: 'file-access',
      reason: 'not-a-directory',
    })
  })

  it('reads byte ranges, returns fewer bytes at EOF, empty past EOF, and throws on missing/dir', async () => {
    const h = await createHarness(kind)
    const filePath = await h.put('range.txt', 'abcdefghij')
    const dirPath = await h.mkdir('folder')
    const decoder = new TextDecoder()

    expect(decoder.decode(await h.files.readRange(filePath, 0, 4))).toBe('abcd')
    expect(decoder.decode(await h.files.readRange(filePath, 3, 4))).toBe('defg')
    expect(decoder.decode(await h.files.readRange(filePath, 7, 10))).toBe('hij')
    expect(await h.files.readRange(filePath, 10, 5)).toEqual(new Uint8Array(0))
    expect(await h.files.readRange(filePath, 100, 5)).toEqual(new Uint8Array(0))
    expect(await h.files.readRange(filePath, 0, 0)).toEqual(new Uint8Array(0))

    await expect(h.files.readRange(joinPath(h.root, 'missing.txt'), 0, 10)).rejects.toMatchObject({
      kind: 'file-access',
      reason: 'not-found',
    })
    await expect(h.files.readRange(dirPath, 0, 10)).rejects.toMatchObject({
      kind: 'file-access',
      reason: 'not-a-file',
    })
  })

  it('reads newly appended bytes when a file grows between reads', async () => {
    const h = await createHarness(kind)
    const filePath = await h.put('growing.jsonl', 'first\n')
    const decoder = new TextDecoder()

    const first = await h.files.readRange(filePath, 0, 64)
    expect(decoder.decode(first)).toBe('first\n')
    expect(await h.files.readRange(filePath, first.length, 64)).toEqual(new Uint8Array(0))

    await h.append('growing.jsonl', 'second\n')
    const second = await h.files.readRange(filePath, first.length, 64)
    expect(decoder.decode(second)).toBe('second\n')
  })

  it('readLines holds back a trailing partial line and resumes from endOffset when it grows', async () => {
    const h = await createHarness(kind)
    const filePath = await h.put('log.jsonl', 'alpha\nbeta\ngam')

    const firstPass = []
    for await (const chunk of readLines(h.files, filePath, 0, { chunkBytes: 4 })) {
      firstPass.push(chunk)
    }
    expect(firstPass).toEqual([
      { lines: ['alpha'], startOffset: 0, endOffset: 6 },
      { lines: ['beta'], startOffset: 6, endOffset: 11 },
    ])

    const resumeAt = firstPass.at(-1)?.endOffset ?? 0
    await h.append('log.jsonl', 'ma\ndelta\n')

    const secondPass = []
    for await (const chunk of readLines(h.files, filePath, resumeAt, { chunkBytes: 4 })) {
      secondPass.push(chunk)
    }
    expect(secondPass).toEqual([
      { lines: ['gamma'], startOffset: 11, endOffset: 17 },
      { lines: ['delta'], startOffset: 17, endOffset: 23 },
    ])
  })

  it('readLines decodes multi-byte UTF-8 split across chunk edges cleanly', async () => {
    const h = await createHarness(kind)
    const line1 = 'café'
    const line2 = '🚀rocket'
    const filePath = await h.put('utf8.jsonl', `${line1}\n${line2}\n`)

    const chunks = []
    // chunkBytes = 2 splits both 'é' (2 bytes) and '🚀' (4 bytes) across reads.
    for await (const chunk of readLines(h.files, filePath, 0, { chunkBytes: 2 })) {
      chunks.push(chunk)
    }
    expect(chunks.flatMap((c) => c.lines)).toEqual([line1, line2])
    expect(chunks[0]?.startOffset).toBe(0)
    const expectedTotalBytes = new TextEncoder().encode(`${line1}\n${line2}\n`).length
    expect(chunks.at(-1)?.endOffset).toBe(expectedTotalBytes)
  })

  it('readLines handles empty files, empty lines, and AbortSignal', async () => {
    const h = await createHarness(kind)
    const emptyPath = await h.put('empty.jsonl', '')
    const emptyChunks = []
    for await (const chunk of readLines(h.files, emptyPath, 0)) emptyChunks.push(chunk)
    expect(emptyChunks).toEqual([])

    const blankPath = await h.put('blanks.jsonl', '\n\n')
    const blankChunks = []
    for await (const chunk of readLines(h.files, blankPath, 0)) blankChunks.push(chunk)
    expect(blankChunks).toEqual([{ lines: ['', ''], startOffset: 0, endOffset: 2 }])

    const longPath = await h.put('abort.jsonl', 'one\ntwo\nthree\n')
    const controller = new AbortController()
    const seen: string[] = []
    await expect(
      (async () => {
        for await (const chunk of readLines(h.files, longPath, 0, {
          chunkBytes: 4,
          signal: controller.signal,
        })) {
          seen.push(...chunk.lines)
          controller.abort()
        }
      })(),
    ).rejects.toThrow()
    expect(seen).toEqual(['one'])
  })
})

/* ----------------------------------------- folded readers in pure core -- */

describe('folded core readers over in-memory FileAccess', () => {
  it('codexSessionFilesOf walks rollouts, reads slices, and handles missing dirs', async () => {
    const mem = memoryFileAccess()
    const dir = absPath('/mem/codex')

    expect(await codexSessionFilesOf(mem, dir).rollouts()).toEqual([])

    const rollout = absPath('/mem/codex/2026/10/02/rollout-2026-10-02T03-00-00-00000000.jsonl')
    mem.put(rollout, `${reading(T0, 42)}\n`, instant(T0 * 1000))
    mem.put(absPath('/mem/codex/2026/10/02/history.jsonl'), 'ignored\n', instant(T0 * 1000))

    const reader = codexSessionsReader(codexSessionFilesOf(mem, dir))
    const print = await reader(instant((T0 + 10) * 1000))
    expect(print.kind === 'read' ? print.windows[0]?.used_percent : null).toBe(42)
  })

  it('readClaudeHeadFile and readCodexHeadFile run purely in memory', async () => {
    const mem = memoryFileAccess()
    const claudeRoot = absPath('/mem/claude')
    const sid = '00000000-0000-4000-8000-000000000001'
    const rel = `-home-dev-app/${sid}/subagents/agent-a1.jsonl`
    mem.put(
      joinPath(claudeRoot, rel),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: sid,
        cwd: '/home/dev/app',
        version: '2.0.0',
        timestamp: '2026-11-20T14:20:00.000Z',
        message: { model: 'claude-opus-5-5' },
      })}\n`,
    )
    mem.put(
      joinPath(claudeRoot, `-home-dev-app/${sid}/subagents/agent-a1.meta.json`),
      JSON.stringify({ agentType: 'Explore', spawnDepth: 1 }),
    )

    const claudeResult = await readClaudeHeadFile(mem, claudeRoot, rel)
    expect(claudeResult.kind).toBe('head')
    if (claudeResult.kind === 'head') {
      expect(claudeResult.head.cwd).toEqual(readFact(absPath('/home/dev/app')))
      expect(claudeResult.head.model).toEqual(readFact('claude-opus-5-5'))
      expect(claudeResult.head.lineage).toEqual({
        kind: 'sub-agent',
        parent: readFact(sid),
        root: readFact(sid),
        agentType: readFact('Explore'),
        depth: readFact(1),
      })
    }

    const missingCodex = await readCodexHeadFile(
      mem,
      absPath('/mem/codex/rollout-2026-11-20T09-20-00-00000000-0000-4000-8000-00000000000b.jsonl'),
    )
    expect(missingCodex.kind).toBe('unread')
    if (missingCodex.kind === 'unread') {
      expect(missingCodex.why).toContain('Path not found')
    }
    expect(ABSENT).toEqual({ kind: 'absent' })
  })

  it('TranscriptMeter tracks a growing transcript across mid-line appends in memory', async () => {
    const mem = memoryFileAccess()
    const path = absPath('/mem/transcript.jsonl')
    const meter = new TranscriptMeter(mem, path)

    expect((await meter.read()).kind).toBe('unavailable')

    const callLine = JSON.stringify({
      type: 'assistant',
      uuid: 'u1',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    })
    mem.put(path, callLine.slice(0, 30))
    const partial = await meter.read()
    expect(partial.kind).toBe('priced')
    if (partial.kind === 'priced') expect(partial.calls).toBe(0)

    mem.append(path, `${callLine.slice(30)}\n`)
    const complete = await meter.read()
    expect(complete.kind).toBe('priced')
    if (complete.kind === 'priced') {
      expect(complete.calls).toBe(1)
      expect(complete.tokens.inputTokens).toBe(100)
      expect(complete.tokens.outputTokens).toBe(50)
    }
  })
})
