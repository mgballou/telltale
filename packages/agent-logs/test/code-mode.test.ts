import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readStepDetail } from '../src/assemble/step-detail.js'
import type { AbsPath, RunId } from '../src/primitives.js'
import { absPath, instant, runId, sourceId } from '../src/primitives.js'
import type { ScanHost, ScanIndexSnapshot } from '../src/scan-index.js'
import { SCAN_INDEX_FORMAT, ScanIndex } from '../src/scan-index.js'
import type { ScanIndexEntry } from '../src/types/scan-index.js'
import type { Source } from '../src/types/source.js'
import type { Step } from '../src/types/step.js'
import { leaksIn, reposIn } from './leaks.js'
import type { MemoryFileAccess } from './memory-file-access.js'
import { memoryFileAccess } from './memory-file-access.js'

/**
 * Two made-up runs, scanned and opened the way the app does it: one of Codex 0.179, whose tool
 * calls are JavaScript, and one of Antigravity, whose results carry an exit code.
 */
const FIXTURES = fileURLToPath(new URL('../fixtures/code-mode', import.meta.url))
const REPO = '/home/dev/projects/example-app'
const CODEX_ROOT = absPath('/home/dev/.codex/sessions')
const AGY_ROOT = absPath('/home/dev/.gemini/antigravity-cli')
const CODEX_FILE = absPath(`${CODEX_ROOT}/2026/12/04/rollout-2026-12-04T10-00-00-00000000-0000-4000-8000-0000000000f1.jsonl`)
const CODEX_RUN = runId('codex:00000000-0000-4000-8000-0000000000f1')
const AGY_RUN = runId('agy:00000000-0000-4000-8000-0000000000f2')
const PULL = 'https://github.com/example/example-app/pull/12'
const NOW = instant(Date.parse('2026-12-05T12:00:00Z'))

const source = (id: string, runner: Source['runner'], rootPath: AbsPath): Source => ({
  id: sourceId(id), label: 'This PC', runner, rootPath, fileCount: 0, totalBytes: 0, minStartedAt: null, maxEndedAt: null,
  lastScannedAt: null, malformedLineCount: 0, unreadableFileCount: 0, unknownEventCount: 0, hasRecoveredHistory: false,
  status: 'ok', hasPlanWindow: false,
})
const SOURCES = [source('codex-local', 'codex', CODEX_ROOT), source('agy-local', 'agy', AGY_ROOT)]

const HOST: ScanHost = {
  gitCommonDir: () => Promise.resolve(absPath(`${REPO}/.git`)),
  agySummaries: () =>
    Promise.resolve([
      { conversationId: '00000000-0000-4000-8000-0000000000f2', workspaceUris: [`file://${REPO}`], parentConversationId: '', nestingDepth: 0, agentName: '' },
    ]),
}

const FIXTURE_FILES = readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.jsonl')).sort()

function tree(): MemoryFileAccess {
  const files = memoryFileAccess(NOW)
  for (const name of FIXTURE_FILES) {
    const [runner, ...rest] = name.split(/[\\/]/)
    files.put(absPath(`${runner === 'codex' ? CODEX_ROOT : AGY_ROOT}/${rest.join('/')}`), readFileSync(join(FIXTURES, name)))
  }
  return files
}

const update = async (index: ScanIndex, files: MemoryFileAccess): Promise<readonly RunId[]> =>
  (await index.update(files, HOST, SOURCES, { now: NOW, mode: 'incremental', verifyCopyContents: false })).changedRunIds

async function opened(id: RunId, files = tree()) {
  const index = ScanIndex.fromSnapshot(null)
  await update(index, files)
  const run = await index.openRun(files, HOST, id, SOURCES, { now: NOW })
  if (run.kind !== 'open') throw new Error(`the run is ${run.kind}`)
  const entry = index.entry(id)
  if (entry === null) throw new Error('the run has no entry')
  return { ...run, files, entry }
}

/** One line for each step, as the pull request shows them. */
const table = (steps: readonly Step[]): string =>
  steps
    .map((s) => {
      const what = s.category === 'Command' ? s.command.replaceAll('\n', ' ⏎ ') : s.summary
      const seconds = s.duration === null ? '-' : (s.duration / 1000).toFixed(1)
      const diff = s.category === 'Edit' ? ` +${String(s.diffStats.added)} -${String(s.diffStats.removed)}` : ''
      return [String(s.sequenceIndex).padStart(2), s.category.padEnd(7), s.isError ? 'ERROR' : 'ok   ', seconds.padStart(5), `${what.slice(0, 90)}${diff}`].join(' | ')
    })
    .join('\n')

const show = (title: string, steps: readonly Step[], entry: ScanIndexEntry): void => {
  if (process.env['SHOW_STEPS'] === undefined) return
  const marks = entry.delivery?.marks.map((m) => `${m.kind} ${m.kind === 'committed' ? m.commit : m.kind === 'pushed' ? m.to : (m.pullRequest ?? '')}`)
  console.log(`${title}\n${table(steps)}\nfiles: [${entry.filesTouched.join(', ')}]\nmarks: [${marks?.join(', ') ?? ''}]`)
}

describe('a Codex run whose tool calls are JavaScript', () => {
  it('shows what it ran, what it changed and what failed', async () => {
    const { record, entry } = await opened(CODEX_RUN)
    show('Codex', record.steps, entry)
    expect(record.steps.map((s) => [s.category, s.category === 'Command' ? s.command : s.summary, s.isError])).toEqual([
      ['Command', `git -C ${REPO} status --short`, false],
      ['Command', 'pnpm test src/retry.test.ts', true],
      ['Edit', 'edit retry.ts, retry.md', false],
      ['Command', 'rg -n retryDelay src', false],
      ['Command', 'rg -n maxDelay docs', false],
      ['Command', 'pnpm test', false],
      ['Command', '', false],
      ['Other', 'mcp__notes__get_note', false],
      ['Edit', 'edit release.yml (declined)', true],
      ['Command', "git commit -am 'Cap the retry delay'", false],
      ['Command', 'git push -u origin cap-retry-delay', false],
      ['Command', 'gh pr create --fill', false],
    ])
    expect(entry.toolCounts).toMatchObject({ Command: 9, Edit: 2, Other: 1 })
    expect(entry.stepCount).toBe(12)
  })

  it('gives a command its folder, exit and own duration, polls or none', async () => {
    const { record } = await opened(CODEX_RUN)
    const command = (text: string) => record.steps.find((s) => s.category === 'Command' && s.command === text)
    expect(command('pnpm test src/retry.test.ts')).toMatchObject({ folder: REPO, exitCode: 1, duration: 3000 })
    expect(command('rg -n maxDelay docs')).toMatchObject({ folder: REPO, exitCode: 1, isError: false })
    // The script that started it ended after a second; the command ran for thirty.
    expect(command('pnpm test')).toMatchObject({ folder: REPO, exitCode: 0, duration: 30_000 })
  })

  it('counts the files an edit wrote, and none a declined edit did not', async () => {
    const { record, entry } = await opened(CODEX_RUN)
    expect(entry.filesTouched).toEqual([`${REPO}/docs/retry.md`, `${REPO}/src/retry.ts`])
    const [edit, declined] = record.steps.filter((s) => s.category === 'Edit')
    expect(edit).toMatchObject({ filesTouched: [`${REPO}/src/retry.ts`, `${REPO}/docs/retry.md`], diffStats: { added: 3, removed: 1 } })
    expect(declined).toMatchObject({ filesTouched: [] })
  })

  it('finds its commit, push and pull request', async () => {
    const { entry } = await opened(CODEX_RUN)
    expect(entry.delivery?.marks).toMatchObject([
      { kind: 'committed', commit: '1a2b3c4' },
      { kind: 'pushed', from: '0f1e2d3', to: '1a2b3c4' },
      { kind: 'opened', pullRequest: PULL, commit: '1a2b3c4' },
    ])
  })

  it('reads a step’s whole output and diff again from the log', async () => {
    const { files, record, sources } = await opened(CODEX_RUN)
    const detail = async (at: number) => {
      const found = sources.get(record.steps[at]?.id ?? (undefined as never))
      return found === undefined ? null : readStepDetail(files, found)
    }
    expect(await detail(1)).toMatchObject({ output: 'FAIL src/retry.test.ts\n  expected 30000, got 64000\n' })
    expect((await detail(2))?.diff).toBe(
      [
        `*** Update File: ${REPO}/src/retry.ts`,
        '@@ -1,3 +1,3 @@',
        ' export function retryDelay(attempt: number): number {',
        '-  return 1000 * 2 ** attempt',
        '+  return Math.min(30_000, 1000 * 2 ** attempt)',
        ' }',
        `*** Add File: ${REPO}/docs/retry.md`,
        '+# Retry',
        '+The delay stops at 30 seconds.',
      ].join('\n'),
    )
    expect((await detail(6))?.output).toContain('PASS 212 tests')
    expect(await detail(7)).toMatchObject({ output: 'Delays stop at 30 seconds.' })
    expect((await detail(8))?.output).toBe('patch rejected by user')
  })

  it('shares each call’s tokens and cost over its steps, and loses none', async () => {
    const { record } = await opened(CODEX_RUN)
    const shared = record.steps.reduce((sum, s) => sum + s.tokenShareTotal, 0)
    // The reply at the end used 12,150 tokens and called no tool.
    expect(shared + 12_150).toBe(record.run.tokensTotal)
    const last = record.steps.slice(-3)
    expect(new Set(last.map((s) => s.apiCallId)).size).toBe(1)
    expect(last.reduce((sum, s) => sum + s.tokenShareTotal, 0)).toBe(12_000)
  })

  it('reads the same however many scans the file grew over', async () => {
    const { entry, record } = await opened(CODEX_RUN)
    const files = tree()
    const lines = readFileSync(join(FIXTURES, FIXTURE_FILES.find((f) => f.startsWith('codex')) ?? ''), 'utf8').split(/(?<=\n)/)
    const index = ScanIndex.fromSnapshot(null)
    for (let i = 4; i <= lines.length; i += 1) {
      files.put(CODEX_FILE, lines.slice(0, i).join(''))
      await update(index, files)
    }
    expect(index.entry(CODEX_RUN)).toMatchObject({ stepCount: 12, toolCounts: entry.toolCounts, filesTouched: entry.filesTouched, delivery: entry.delivery, tokensTotal: record.run.tokensTotal, activeDuration: entry.activeDuration })
  })
})

describe('an Antigravity run with exit codes', () => {
  it('marks the failed command, and not the search that found nothing', async () => {
    const { record, entry } = await opened(AGY_RUN)
    show('Antigravity', record.steps, entry)
    expect(record.steps.map((s) => (s.category === 'Command' ? [s.command, s.exitCode, s.isError] : s.category))).toEqual([
      ['ls src', 0, false],
      ['pnpm test src/retry.test.ts', 1, true],
      ['grep -rn maxDelay docs', 1, false],
    ])
  })
})

describe('a scan saved before these runs could be read', () => {
  it('reads them again once', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files)
    const now = index.snapshot()
    const old: ScanIndexSnapshot = {
      ...now,
      format: 12,
      entries: now.entries.map((e) => ({ ...e, stepCount: 1, filesTouched: [], delivery: { marks: [], cut: false, turnEndedAt: null } })),
    }
    const loaded = ScanIndex.fromSnapshot(old)
    expect([...(await update(loaded, files))].sort()).toEqual([AGY_RUN, CODEX_RUN])
    expect(loaded.entry(CODEX_RUN)?.delivery?.marks.at(-1)).toMatchObject({ kind: 'opened', pullRequest: PULL })
    expect(loaded.snapshot().format).toBe(SCAN_INDEX_FORMAT)

    const mark = files.reads.length
    const again = ScanIndex.fromSnapshot(loaded.snapshot())
    expect(await update(again, files)).toEqual([])
    expect(files.reads.slice(mark)).toEqual([])
  })
})

describe('the made-up runs', () => {
  it.each(FIXTURE_FILES)('%s names nothing real', (name) => {
    const text = readFileSync(join(FIXTURES, name), 'utf8')
    expect(leaksIn(text, { username: userInfo().username, home: homedir() })).toEqual([])
    expect(reposIn(text)).toEqual([])
  })
})
