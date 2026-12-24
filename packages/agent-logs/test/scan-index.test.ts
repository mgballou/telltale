/**
 * The scan index: one entry per run, and a second scan that reads
 * only what moved. The trees are built in memory from the fictional fixtures
 * under `fixtures/runs/`, so every read is recorded.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { AgySummaryRow } from '../src/agy-head.js'
import type { AbsPath, Instant, RunId } from '../src/primitives.js'
import { absPath, dollars, instant, runId, sourceId } from '../src/primitives.js'
import { PRICES_VERSION } from '../src/pricing.js'
import type { ScanHost, ScanIndexSnapshot, ScanProgress, ScanUpdate } from '../src/scan-index.js'
import { SCAN_INDEX_FORMAT, ScanIndex, scanIndexSnapshotOf } from '../src/scan-index.js'
import { readStepDetail } from '../src/assemble/step-detail.js'
import type { Source } from '../src/types/source.js'
import type { MemoryFileAccess } from './memory-file-access.js'
import { memoryFileAccess } from './memory-file-access.js'

const FIXTURES = fileURLToPath(new URL('../fixtures/runs', import.meta.url))

const CLAUDE_ROOT = absPath('/home/dev/.claude/projects')
const CODEX_ROOT = absPath('/home/dev/.codex/sessions')
const AGY_ROOT = absPath('/home/dev/.gemini/antigravity-cli')
const REPO = '/home/dev/projects/example-app'
const WORKTREE = '/home/dev/projects/.worktrees/example-app-ui'

const SLUG = '-home-dev-projects-example-app'
const WT_SLUG = '-home-dev-projects--worktrees-example-app-ui'
const CLAUDE_MAIN = runId('claude_code:00000000-0000-4000-8000-000000000101')
const CLAUDE_WT = runId('claude_code:00000000-0000-4000-8000-000000000201')
const CODEX_RUN = runId('codex:00000000-0000-4000-8000-0000000000d1')
const AGY_RUN = runId('agy:00000000-0000-4000-8000-0000000000e1')

const claudeRootFile = absPath(`${CLAUDE_ROOT}/${SLUG}/00000000-0000-4000-8000-000000000101.jsonl`)
const claudeSubFile = absPath(
  `${CLAUDE_ROOT}/${SLUG}/00000000-0000-4000-8000-000000000101/subagents/agent-a0000000000000101.jsonl`,
)
const worktreeFile = absPath(`${CLAUDE_ROOT}/${WT_SLUG}/00000000-0000-4000-8000-000000000201.jsonl`)
const codexDir = `${CODEX_ROOT}/2026/11/20`
const codexRootFile = absPath(`${codexDir}/rollout-2026-11-20T10-00-00-00000000-0000-4000-8000-0000000000d1.jsonl`)
const fixtureCodexRootFile = join(FIXTURES, 'codex', '2026', '11', '20', 'rollout-2026-11-20T10-00-00-00000000-0000-4000-8000-0000000000d1.jsonl')
const codexSubFile = absPath(`${codexDir}/rollout-2026-11-20T10-00-07-00000000-0000-4000-8000-0000000000d2.jsonl`)

const AGY_ROWS: readonly AgySummaryRow[] = [
  {
    conversationId: '00000000-0000-4000-8000-0000000000e1',
    workspaceUris: [`file://${REPO}`],
    parentConversationId: '',
    nestingDepth: 0,
    agentName: '',
  },
  {
    conversationId: '00000000-0000-4000-8000-0000000000e2',
    workspaceUris: [`file://${REPO}`],
    parentConversationId: '00000000-0000-4000-8000-0000000000e1',
    nestingDepth: 1,
    agentName: 'research',
  },
]

const T0 = instant(Date.parse('2026-11-30T12:00:00Z'))
const later = (ms: number): Instant => instant(T0 + ms)

const source = (id: string, runner: Source['runner'], rootPath: AbsPath, label = 'This PC'): Source => ({
  id: sourceId(id),
  label,
  runner,
  rootPath,
  fileCount: 0,
  totalBytes: 0,
  minStartedAt: null,
  maxEndedAt: null,
  lastScannedAt: null,
  malformedLineCount: 0,
  unreadableFileCount: 0,
  unknownEventCount: 0,
  hasRecoveredHistory: false,
  status: 'ok',
  hasPlanWindow: false,
})

const SOURCES: readonly Source[] = [
  source('claude-local', 'claude_code', CLAUDE_ROOT),
  source('codex-local', 'codex', CODEX_ROOT),
  source('agy-local', 'agy', AGY_ROOT),
]

function* filesUnder(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

/** The three fixture runs, plus a one-file Claude Code run in a worktree of the same repository. */
function tree(): MemoryFileAccess {
  const files = memoryFileAccess(T0)
  const copy = (from: string, to: string): void => {
    for (const path of filesUnder(join(FIXTURES, from))) {
      files.put(absPath(`${to}/${relative(join(FIXTURES, from), path)}`), readFileSync(path))
    }
  }
  copy('claude', CLAUDE_ROOT)
  copy('codex', CODEX_ROOT)
  copy('agy', AGY_ROOT)
  const main = readFileSync(join(FIXTURES, 'claude', SLUG, '00000000-0000-4000-8000-000000000101.jsonl'), 'utf8')
  files.put(
    worktreeFile,
    main.replaceAll('000000000101', '000000000201').replaceAll(`"cwd":"${REPO}"`, `"cwd":"${WORKTREE}"`),
  )
  return files
}

interface CountingHost extends ScanHost {
  readonly gitCalls: string[]
  readonly agyCalls: string[]
}

function host(): CountingHost {
  const gitCalls: string[] = []
  const agyCalls: string[] = []
  return {
    gitCalls,
    agyCalls,
    gitCommonDir(cwd: AbsPath): Promise<AbsPath | null> {
      gitCalls.push(cwd)
      return Promise.resolve(cwd === REPO || cwd === WORKTREE ? absPath(`${REPO}/.git`) : null)
    },
    agySummaries(): Promise<readonly AgySummaryRow[]> {
      agyCalls.push('rows')
      return Promise.resolve(AGY_ROWS)
    },
  }
}

const update = (
  index: ScanIndex,
  files: MemoryFileAccess,
  h: ScanHost,
  extra: { mode?: 'incremental' | 'full'; verifyCopyContents?: boolean; signal?: AbortSignal; onProgress?: (p: ScanProgress) => void; clock?: () => number } = {},
): Promise<ScanUpdate> =>
  index.update(files, h, SOURCES, { now: T0, mode: extra.mode ?? 'incremental', verifyCopyContents: false, ...extra })

/** Paths read since `mark`, each once. */
const readSince = (files: MemoryFileAccess, mark: number): readonly string[] =>
  [...new Set(files.reads.slice(mark).map((r) => r.path))].sort()

function roundTrip(snapshot: ScanIndexSnapshot): ScanIndexSnapshot {
  const back = scanIndexSnapshotOf(JSON.parse(JSON.stringify(snapshot)))
  if (back === null) throw new Error('the snapshot did not survive JSON')
  expect(back).toEqual(snapshot)
  return back
}

const CODEX_LINE =
  '{"timestamp":"2026-11-20T10:40:00.000Z","type":"event_msg","ordinal":31,"payload":{"type":"task_complete","turn_id":"turn-3"}}\n'

const claudeLine = (session: string, uuid: string, at: string): string =>
  `${JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: 'external',
    cwd: REPO,
    sessionId: session,
    version: '2.9.0',
    entrypoint: 'cli',
    uuid,
    timestamp: at,
    type: 'assistant',
    requestId: `req_${uuid.slice(-4)}`,
    message: {
      model: 'claude-opus-5',
      id: `msg_${uuid.slice(-4)}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'One more thing.' }],
      stop_reason: null,
      usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
    },
  })}\n`

/** A fresh index's entry for `id` over the same files: what an incremental result must equal. */
async function freshEntry(files: MemoryFileAccess, id: RunId): Promise<unknown> {
  const index = ScanIndex.fromSnapshot(null)
  await update(index, files, host())
  return index.entry(id)
}

/* ------------------------------------------------------------------ tests -- */

describe('ScanIndex: the first scan', () => {
  it('keeps one entry per run, with sub-agent files joined to their roots', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    const result = await update(index, files, host())

    const ids = index.entries().map((e) => e.runId).sort()
    expect(ids).toEqual([AGY_RUN, CLAUDE_MAIN, CLAUDE_WT, CODEX_RUN].sort())
    expect(result.changedRunIds.slice().sort()).toEqual(ids)
    expect(result.problems).toEqual([])

    const claude = index.entry(CLAUDE_MAIN)
    expect(claude?.fileFingerprints).toHaveLength(4)
    expect(claude?.fileFingerprints[0]?.path).toBe(claudeRootFile)
    expect(claude?.subAgentCount).toBe(3)
    expect(index.entry(CODEX_RUN)?.fileFingerprints).toHaveLength(3)
    expect(index.entry(AGY_RUN)?.fileFingerprints).toHaveLength(2)

    for (const entry of index.entries()) {
      expect(entry.tokensByModel.length).toBeGreaterThan(0)
      for (const fp of entry.fileFingerprints) expect(fp.byteOffset).toBe(fp.sizeBytes)
    }
  })

  it('folds a worktree into its repository and asks git once per distinct cwd', async () => {
    const h = host()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, tree(), h)

    expect(h.gitCalls.slice().sort()).toEqual([REPO, WORKTREE].sort())
    const projects = index.projects()
    expect(projects.map((p) => p.name)).toEqual(['example-app'])
    expect(projects[0]?.worktreePaths).toEqual([REPO, WORKTREE].sort())
    expect(index.entry(CLAUDE_WT)?.projectId).toBe(index.entry(CLAUDE_MAIN)?.projectId)
  })
})

describe('ScanIndex: a second scan', () => {
  it('reads no file body when nothing changed, in the same index', async () => {
    const files = tree()
    const h = host()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, h)
    const mark = files.reads.length
    const before = index.entries()

    const result = await update(index, files, h)
    expect(files.reads.length - mark).toBe(0)
    expect(result.changedRunIds).toEqual([])
    expect(result.removedRunIds).toEqual([])
    expect(index.entries()).toEqual(before)
    expect(h.gitCalls).toHaveLength(2)
    // An agy session's folder is not in its transcript, so each scan asks for the rows.
    expect(h.agyCalls).toHaveLength(2)
  })

  it('reads no file body when nothing changed, from a saved snapshot', async () => {
    const files = tree()
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const snapshot = roundTrip(first.snapshot())
    const mark = files.reads.length

    const h = host()
    const second = ScanIndex.fromSnapshot(snapshot)
    const result = await update(second, files, h)
    expect(files.reads.length - mark).toBe(0)
    expect(h.gitCalls).toEqual([])
    expect(h.agyCalls).toHaveLength(1)
    expect(result.changedRunIds).toEqual([])
    expect(second.entries()).toEqual(first.entries())
    expect(second.projects()).toEqual(first.projects())
  })

  it('reads an appended file from its offset on a metadata-only scan, and the entry matches a fresh scan', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const offset = index.entry(CODEX_RUN)?.fileFingerprints[0]?.byteOffset ?? -1
    expect(offset).toBeGreaterThan(0)

    // Twice, so the second resume goes on from the first.
    for (const [i, at] of [later(1000), later(2000)].entries()) {
      files.append(codexRootFile, CODEX_LINE, at)
      const mark = files.reads.length
      const result = await update(index, files, host())
      expect(readSince(files, mark)).toEqual([codexRootFile])
      for (const read of files.reads.slice(mark)) expect(read.offset).toBeGreaterThanOrEqual(offset + i * CODEX_LINE.length)
      expect(result.changedRunIds).toEqual([CODEX_RUN])
    }
    const fresh = ScanIndex.fromSnapshot(null)
    await update(fresh, files, host())
    expect(index.entry(CODEX_RUN)).toEqual(fresh.entry(CODEX_RUN))
    expect(index.logFilesOf(CODEX_RUN)).toEqual(fresh.logFilesOf(CODEX_RUN))
  })

  it('reads an appended Claude Code sub-agent file from its offset on a metadata-only scan', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const offset = index.entry(CLAUDE_MAIN)?.fileFingerprints.find((f) => f.path === claudeSubFile)?.byteOffset ?? -1
    files.append(
      claudeSubFile,
      claudeLine('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-9000-000000000099', '2026-11-20T09:03:30.000Z'),
      later(1000),
    )
    const mark = files.reads.length
    await update(index, files, host())
    expect(readSince(files, mark)).toEqual([claudeSubFile])
    for (const read of files.reads.slice(mark)) expect(read.offset).toBeGreaterThanOrEqual(offset)
    expect(index.entry(CLAUDE_MAIN)).toEqual(await freshEntry(files, CLAUDE_MAIN))
  })

  it('re-reads a run from the start when a file grew before a copy scan, and the entry matches a fresh scan', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const offset = index.entry(CODEX_RUN)?.fileFingerprints[0]?.byteOffset ?? -1
    expect(offset).toBeGreaterThan(0)

    files.append(codexRootFile, CODEX_LINE, later(1000))
    const mark = files.reads.length
    const result = await update(index, files, host(), { verifyCopyContents: true })

    // The copy scan reads every log to check it, so this names the run's own files.
    expect(readSince(files, mark).filter((path) => path.startsWith(codexDir))).toEqual([
      codexRootFile,
      codexSubFile,
      absPath(`${codexDir}/rollout-2026-11-20T10-00-30-00000000-0000-4000-8000-0000000000d3.jsonl`),
    ])
    for (const read of files.reads.slice(mark)) expect(read.offset).toBe(0)
    expect(result.changedRunIds).toEqual([CODEX_RUN])
    const entry = index.entry(CODEX_RUN)
    expect(entry?.fileFingerprints[0]?.byteOffset).toBe(offset + CODEX_LINE.length)
    expect(entry?.endedAt).toBe(Date.parse('2026-11-20T10:40:00.000Z'))
    expect(entry).toEqual(await freshEntry(files, CODEX_RUN))
  })

  it('keeps cache writes from an equal-total legacy row appended after a warm scan', async () => {
    const files = tree()
    const legacyFile = absPath(`${codexDir}/rollout-2026-11-20T10-00-30-00000000-0000-4000-8000-0000000000d3.jsonl`)
    const sourceText = readFileSync(join(FIXTURES, 'codex', '2026', '11', '20', legacyFile.split('/').at(-1) ?? ''), 'utf8')
      .replaceAll('gpt-6-luna', 'gpt-5.6-sol')
    const duplicate = sourceText.split('\n').find((line) => line.includes('"type":"token_count"') && line.includes('"total_tokens":6290'))
    if (duplicate === undefined) throw new Error('missing legacy usage row')
    files.put(legacyFile, sourceText.replace(duplicate, duplicate
      .replaceAll('"cached_input_tokens":2000,', '')
      .replaceAll('"cache_write_input_tokens":0,', '')), T0)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    const appended = duplicate
      .replaceAll('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
      .replace('"timestamp":"2026-11-20T10:00:34.000Z"', '"timestamp":"2026-11-20T10:00:35.000Z"') + '\n'
    files.append(legacyFile, appended, later(1000))

    await update(index, files, host())
    const incremental = index.entry(CODEX_RUN)
    const fresh = await freshEntry(files, CODEX_RUN)
    expect(incremental).toEqual(fresh)
    expect(incremental?.tokensBySession.flat(1).some((part) => (part.tokens.cacheWriteUnknownTokens ?? 0) > 0)).toBe(true)
    expect(incremental?.costEstimate).toMatchObject({ kind: 'unpriced', why: 'cache-write retention window not recorded for gpt-5.6-sol' })
  })

  it('reassembles a Claude run when a sub-agent file grew before a copy scan, and the entry matches a fresh scan', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const before = index.entry(CLAUDE_MAIN)

    files.append(
      claudeSubFile,
      claudeLine('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-9000-000000000099', '2026-11-20T09:03:30.000Z'),
      later(1000),
    )
    const mark = files.reads.length
    await update(index, files, host(), { verifyCopyContents: true })

    expect(readSince(files, mark)).toContain(claudeRootFile)
    expect(readSince(files, mark)).toContain(claudeSubFile)
    for (const read of files.reads.slice(mark)) expect(read.offset).toBe(0)
    const after = index.entry(CLAUDE_MAIN)
    expect(after?.tokensTotal).toBeGreaterThan(before?.tokensTotal ?? 0)
    expect(after).toEqual(await freshEntry(files, CLAUDE_MAIN))
  })

  it('after a launch, reads only the appended file of a one-file run', async () => {
    const files = tree()
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const snapshot = roundTrip(first.snapshot())

    files.append(
      worktreeFile,
      claudeLine('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-9000-000000000098', '2026-11-20T09:45:00.000Z'),
      later(2000),
    )
    const mark = files.reads.length
    const second = ScanIndex.fromSnapshot(snapshot)
    const result = await update(second, files, host())

    expect(readSince(files, mark)).toEqual([worktreeFile])
    expect(result.changedRunIds).toEqual([CLAUDE_WT])
    expect(second.entry(CLAUDE_WT)).toEqual(await freshEntry(files, CLAUDE_WT))
  })

  it('reads a file that shrank again from 0', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    const whole = readFileSync(join(FIXTURES, 'codex', '2026', '11', '20', codexRootFile.split('/').at(-1) ?? ''), 'utf8')
    const shorter = `${whole.split('\n').slice(0, 20).join('\n')}\n`
    files.put(codexRootFile, shorter, later(3000))
    const mark = files.reads.length
    await update(index, files, host())

    const rootReads = files.reads.slice(mark).filter((r) => r.path === codexRootFile)
    expect(rootReads[0]?.offset).toBe(0)
    const entry = index.entry(CODEX_RUN)
    expect(entry?.fileFingerprints[0]?.byteOffset).toBe(new TextEncoder().encode(shorter).length)
    expect(entry).toEqual(await freshEntry(files, CODEX_RUN))
  })

  it('takes a run out of the index when its root file is deleted, and its sub-agents wait', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    files.remove(codexRootFile)
    const result = await update(index, files, host())
    expect(result.removedRunIds).toEqual([CODEX_RUN])
    expect(index.entry(CODEX_RUN)).toBeNull()
    expect(result.problems.filter((p) => p.problem.kind === 'no-root').map((p) => p.path)).toHaveLength(2)

    /* the waiting files are not read again while nothing changes */
    const mark = files.reads.length
    await update(index, files, host())
    expect(files.reads.length - mark).toBe(0)
  })

  it('assembles a run again without a deleted sub-agent file', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    files.remove(codexSubFile)
    const result = await update(index, files, host())
    expect(result.changedRunIds).toEqual([CODEX_RUN])
    expect(index.entry(CODEX_RUN)?.fileFingerprints.map((f) => f.path)).not.toContain(codexSubFile)
    expect(index.entry(CODEX_RUN)).toEqual(await freshEntry(files, CODEX_RUN))
  })

  it('holds a sub-agent until its root appears', async () => {
    const files = tree()
    const rootText = new TextDecoder().decode(await files.readRange(codexRootFile, 0, 1 << 20))
    files.remove(codexRootFile)
    const index = ScanIndex.fromSnapshot(null)
    const first = await update(index, files, host())
    expect(index.entry(CODEX_RUN)).toBeNull()
    expect(first.problems.filter((p) => p.problem.kind === 'no-root')).toHaveLength(2)

    files.put(codexRootFile, rootText, later(4000))
    const second = await update(index, files, host())
    expect(second.changedRunIds).toEqual([CODEX_RUN])
    expect(second.problems).toEqual([])
    expect(index.entry(CODEX_RUN)?.fileFingerprints).toHaveLength(3)
  })

  it('starts over when the snapshot has another format', async () => {
    const files = tree()
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const stale = { ...roundTrip(first.snapshot()), format: SCAN_INDEX_FORMAT + 1 }

    const second = ScanIndex.fromSnapshot(stale)
    expect(second.entries()).toEqual([])
    const mark = files.reads.length
    await update(second, files, host())
    expect(readSince(files, mark)).toContain(codexRootFile)
    expect(second.entries()).toHaveLength(4)
  })

  it('full mode reads every file again', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const mark = files.reads.length
    await update(index, files, host(), { mode: 'full' })
    expect(readSince(files, mark)).toContain(claudeRootFile)
    expect(index.entries()).toHaveLength(4)
  })
})

describe('scanIndexSnapshotOf', () => {
  it('refuses a value that is not a snapshot, and drops rows that fail their check', () => {
    expect(scanIndexSnapshotOf(null)).toBeNull()
    expect(scanIndexSnapshotOf([])).toBeNull()
    expect(scanIndexSnapshotOf({ format: 1, pricesVersion: 'x', files: [], projects: [], entries: [] })).toBeNull()
    const kept = scanIndexSnapshotOf({
      format: 1,
      pricesVersion: 'x',
      files: [{ path: '/a' }],
      projects: [],
      entries: [{ runId: 'r' }],
      waiting: [{ path: '/b', runId: null }],
    })
    expect(kept?.files).toEqual([])
    expect(kept?.entries).toEqual([])
    expect(kept?.waiting).toHaveLength(1)
  })
})

describe('ScanIndex: repricing', () => {
  it.each(['restart', 'source adoption'] as const)('refreshes the stored missing-rate reason on %s without reading unchanged logs', async (path) => {
    const files = tree()
    files.put(codexRootFile, readFileSync(fixtureCodexRootFile, 'utf8')
      .replace('"model":"gpt-6.2-sol"', '"model":"unknown-m"')
      .split('\n')
      .map((line) => line.includes('"response_id":"resp-d1-2"')
        ? line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
        : line)
      .join('\n'))
    const fresh = ScanIndex.fromSnapshot(null)
    await update(fresh, files, host(), { mode: 'full' })
    const saved = fresh.snapshot()
    const expected = fresh.entry(CODEX_RUN)?.costEstimate
    expect(expected).toMatchObject({ kind: 'unpriced', why: 'no published rate for unknown-m' })
    const stale = roundTrip({
      ...saved,
      entries: saved.entries.map((entry) => entry.runId === CODEX_RUN && entry.costEstimate.kind === 'unpriced'
        ? { ...entry, costEstimate: { ...entry.costEstimate, why: 'no published rate for unknown-m; cache-write retention window not recorded for unknown-m' } }
        : entry),
    })

    const index = ScanIndex.fromSnapshot(path === 'restart' ? stale : null)
    if (path === 'restart') {
      expect(index.repricedOnLoad).toBe(1)
    } else {
      const adopted = index.adoptSources(stale, SOURCES.map((item) => item.id))
      expect(adopted.changedRunIds).toContain(CODEX_RUN)
    }
    const mark = files.reads.length
    await update(index, files, host())
    expect(index.entry(CODEX_RUN)?.costEstimate).toEqual(expected)
    expect(index.snapshot().entries).toEqual(saved.entries)
    expect(ScanIndex.fromSnapshot(roundTrip(index.snapshot())).repricedOnLoad).toBe(0)
    expect(readSince(files, mark)).toEqual([])
  })

  it.each(['priced', 'unpriced'] as const)('keeps a pending Codex rescan across a partial upgrade and reload with %s old cost', async (oldCostKind) => {
    const files = tree()
    const original = readFileSync(fixtureCodexRootFile, 'utf8')
    files.put(codexRootFile, original
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => line.includes('"response_id":"resp-d1-2"')
        ? line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
        : line)
      .join('\n'))
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const saved = roundTrip(first.snapshot())
    const stale: ScanIndexSnapshot = {
      ...saved,
      pricesVersion: '2026-01-01',
      entries: saved.entries.map((entry) => ({
        ...entry,
        ...(entry.runId === CODEX_RUN && oldCostKind === 'priced'
          ? { costEstimate: { kind: 'priced' as const, dollars: dollars(0.01), priceTableVersion: '2026-01-01' } }
          : {}),
        tokensBySession: entry.tokensBySession.map((session) => session.map((part) => {
          const unknown = part.tokens.cacheWriteUnknownTokens ?? 0
          if (unknown === 0) return part
          const tokens = { ...part.tokens, inputTokens: part.tokens.inputTokens + unknown }
          delete tokens.cacheWriteUnknownTokens
          return { ...part, tokens }
        })),
      })),
    }
    const upgraded = ScanIndex.fromSnapshot(stale)
    const claude = SOURCES.filter((item) => item.runner === 'claude_code')
    await upgraded.update(files, host(), claude, { now: T0, mode: 'incremental' })
    expect(upgraded.entry(CODEX_RUN)?.costEstimate.kind).not.toBe('priced')
    expect(upgraded.snapshot().entries.find((entry) => entry.runId === CODEX_RUN)?.costEstimate.kind).not.toBe('priced')

    const relaunched = ScanIndex.fromSnapshot(roundTrip(upgraded.snapshot()))
    const mark = files.reads.length
    await update(relaunched, files, host())
    expect(readSince(files, mark)).toContain(codexRootFile)
    const fresh = ScanIndex.fromSnapshot(null)
    await update(fresh, files, host(), { mode: 'full' })
    expect(relaunched.entry(CODEX_RUN)?.tokensBySession).toEqual(fresh.entry(CODEX_RUN)?.tokensBySession)
    expect(relaunched.entry(CODEX_RUN)?.costEstimate).toEqual(fresh.entry(CODEX_RUN)?.costEstimate)
    expect(relaunched.entry(CODEX_RUN)?.costEstimate).toMatchObject({
      kind: 'unpriced',
      why: 'cache-write retention window not recorded for gpt-5.6-sol',
    })
  })

  it('removes a Codex run whose root disappeared during its first upgrade scan', async () => {
    const files = tree()
    files.remove(codexSubFile)
    files.remove(absPath(`${codexDir}/rollout-2026-11-20T10-00-30-00000000-0000-4000-8000-0000000000d3.jsonl`))
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const saved = roundTrip(first.snapshot())
    const stale: ScanIndexSnapshot = { ...saved, pricesVersion: '2026-01-01' }
    const upgraded = ScanIndex.fromSnapshot(stale)
    files.remove(codexRootFile)

    const result = await update(upgraded, files, host())
    expect(result.removedRunIds).toContain(CODEX_RUN)
    expect(upgraded.entry(CODEX_RUN)).toBeNull()
    expect(upgraded.snapshot().entries.map((entry) => entry.runId)).not.toContain(CODEX_RUN)
  })

  it('reprices stale entries and rereads Codex files for token-accounting migrations', async () => {
    const files = tree()
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const saved = roundTrip(first.snapshot())
    const stale: ScanIndexSnapshot = {
      ...saved,
      pricesVersion: '2026-01-01',
      entries: saved.entries.map((e) => ({
        ...e,
        costEstimate: { kind: 'unmeasured', priceTableVersion: '2026-01-01', why: 'old table' },
      })),
    }

    const mark = files.reads.length
    const second = ScanIndex.fromSnapshot(stale)
    expect(second.repricedOnLoad).toBe(4)
    for (const entry of second.entries()) {
      const was = first.entry(entry.runId)?.costEstimate
      const now = entry.costEstimate
      expect(now.kind).toBe(entry.runner === 'codex' ? 'unmeasured' : was?.kind)
      expect(now.priceTableVersion).toBe(PRICES_VERSION)
      if (now.kind === 'priced' && was?.kind === 'priced') expect(now.dollars).toBeCloseTo(was.dollars, 9)
    }
    await update(second, files, host())
    const reread = readSince(files, mark)
    expect(reread).toContain(codexRootFile)
    expect(reread.every((path) => path.startsWith(codexDir))).toBe(true)
    expect(second.entry(CODEX_RUN)?.costEstimate).toEqual(first.entry(CODEX_RUN)?.costEstimate)
    expect(ScanIndex.fromSnapshot(saved).repricedOnLoad).toBe(0)
  })

  it('re-reads legacy Codex entries whose index cannot record cache-write retention', async () => {
    const files = tree()
    const original = readFileSync(fixtureCodexRootFile, 'utf8')
    const withWrites = original
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => {
        if (!line.includes('"response_id":"resp-d1-2"')) return line
        return line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
      })
      .join('\n')
    files.put(codexRootFile, withWrites)

    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const saved = roundTrip(first.snapshot())
    const stale: ScanIndexSnapshot = {
      ...saved,
      pricesVersion: '2026-01-01',
      entries: saved.entries.map((entry) => ({
        ...entry,
        tokensBySession: entry.tokensBySession.map((session) =>
          session.map((part) => {
            const unknown = part.tokens.cacheWriteUnknownTokens ?? 0
            if (unknown === 0) return part
            const tokens = { ...part.tokens, inputTokens: part.tokens.inputTokens + unknown }
            delete tokens.cacheWriteUnknownTokens
            return { ...part, tokens }
          }),
        ),
      })),
    }

    const mark = files.reads.length
    const incremental = ScanIndex.fromSnapshot(stale)
    await update(incremental, files, host(), { mode: 'incremental' })
    expect(readSince(files, mark)).toContain(codexRootFile)
    expect(incremental.entry(CODEX_RUN)?.tokensBySession).toEqual(first.entry(CODEX_RUN)?.tokensBySession)
    expect(incremental.entry(CODEX_RUN)?.costEstimate).toEqual(first.entry(CODEX_RUN)?.costEstimate)
    expect(incremental.entry(CODEX_RUN)?.costEstimate).toMatchObject({
      kind: 'unpriced',
      why: 'cache-write retention window not recorded for gpt-5.6-sol',
    })
  })
})

describe('ScanIndex: a session with no usage counts as unpriced', () => {
  const SUBAGENTS = `${CLAUDE_ROOT}/${SLUG}/00000000-0000-4000-8000-000000000101/subagents`

  /** The main Claude Code run gains a sub-agent whose log holds its prompt and no usage. */
  function withEmptySubAgent(): MemoryFileAccess {
    const files = tree()
    const first = readFileSync(join(FIXTURES, 'claude', SLUG, '00000000-0000-4000-8000-000000000101', 'subagents', 'agent-a0000000000000102.jsonl'), 'utf8').split('\n')[0] ?? ''
    files.put(absPath(`${SUBAGENTS}/agent-a0000000000000104.jsonl`), `${first.replaceAll('000000000102', '000000000104')}\n`)
    return files
  }

  it("a run's est. $ sums its sessions: the known dollars stay, and N counts sessions", async () => {
    const plain = ScanIndex.fromSnapshot(null)
    await update(plain, tree(), host())
    const was = plain.entry(CLAUDE_MAIN)
    expect(was?.costEstimate.kind).toBe('priced')

    const index = ScanIndex.fromSnapshot(null)
    await update(index, withEmptySubAgent(), host())
    const entry = index.entry(CLAUDE_MAIN)
    const sessions = entry?.tokensBySession ?? []
    expect(sessions.length).toBe((was?.tokensBySession.length ?? 0) + 1)
    expect(sessions.filter((s) => s.length === 0)).toHaveLength(1)
    expect(entry?.costEstimate).toMatchObject({
      kind: 'unpriced',
      unpricedModels: [],
      why: 'no token usage to price',
      pricedRunCount: sessions.length - 1,
      totalRunCount: sessions.length,
    })
    const known = was?.costEstimate.kind === 'priced' ? was.costEstimate.dollars : NaN
    expect(entry?.costEstimate.kind === 'unpriced' ? entry.costEstimate.partialDollars : NaN).toBeCloseTo(known, 9)

    // The record page reads the same cost from the run itself.
    const opened = await index.openRun(withEmptySubAgent(), host(), CLAUDE_MAIN, SOURCES, { now: T0 })
    expect(opened.kind === 'open' ? opened.record.run.costEstimate : null).toEqual(entry?.costEstimate)

    // Every run's tokens by session add up to its tokens by model.
    for (const e of index.entries()) {
      const bySession = e.tokensBySession.flat().reduce((n, t) => n + t.tokens.inputTokens + t.tokens.outputTokens + t.tokens.cacheReadTokens, 0)
      const byModel = e.tokensByModel.reduce((n, t) => n + t.tokens.inputTokens + t.tokens.outputTokens + t.tokens.cacheReadTokens, 0)
      expect(bySession).toBe(byModel)
    }
  })

  it('a reprice prices each session and sums them, so N still counts sessions', async () => {
    const index = ScanIndex.fromSnapshot(null)
    await update(index, withEmptySubAgent(), host())
    const saved = roundTrip(index.snapshot())
    const stale: ScanIndexSnapshot = {
      ...saved,
      pricesVersion: '2026-01-01',
      entries: saved.entries.map((e) => ({ ...e, costEstimate: { kind: 'unmeasured', priceTableVersion: '2026-01-01', why: 'old table' } })),
    }
    const again = ScanIndex.fromSnapshot(stale)
    expect(again.repricedOnLoad).toBe(saved.entries.length)
    const now = again.entry(CLAUDE_MAIN)?.costEstimate
    const sessions = index.entry(CLAUDE_MAIN)?.tokensBySession.length ?? 0
    expect(now).toMatchObject({ kind: 'unpriced', pricedRunCount: sessions - 1, totalRunCount: sessions, priceTableVersion: PRICES_VERSION })
  })

  it('a snapshot of format 1, whose entries lack tokensBySession, is read again in full and keeps its galaxy centers', async () => {
    const files = withEmptySubAgent()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const saved = roundTrip(index.snapshot())
    // As the app saved it before unmeasured runs counted as unpriced: format 1, no per-session
    // tokens, the run's old priced cost, and galaxy centers this test moves so a fresh placement
    // could not match them by chance.
    const old = {
      ...saved,
      format: 1,
      entries: saved.entries.map((e) => ({
        ...Object.fromEntries(Object.entries(e).filter(([key]) => key !== 'tokensBySession')),
        ...(e.runId === CLAUDE_MAIN ? { costEstimate: { kind: 'priced', dollars: 1, priceTableVersion: PRICES_VERSION } } : {}),
      })),
      layout: (saved.layout ?? []).map((row) => ({ ...row, x: row.x + 100 })),
    }
    const parsed = scanIndexSnapshotOf(JSON.parse(JSON.stringify(old)))
    expect(parsed?.entries).toEqual([])

    const loaded = ScanIndex.fromSnapshot(parsed)
    expect(loaded.entries()).toEqual([])
    const mark = files.reads.length
    await update(loaded, files, host())
    expect(readSince(files, mark)).toContain(claudeRootFile)
    expect(loaded.entry(CLAUDE_MAIN)?.costEstimate).toEqual(index.entry(CLAUDE_MAIN)?.costEstimate)
    expect(loaded.snapshot().layout).toEqual(old.layout)
  })

  it('keeps current-format entries without rescanning them', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const saved = roundTrip(index.snapshot())
    expect(saved.format).toBe(SCAN_INDEX_FORMAT)
    expect(SCAN_INDEX_FORMAT).toBe(7)

    const loaded = ScanIndex.fromSnapshot(saved)
    expect(loaded.entries()).toEqual(index.entries())
    const mark = files.reads.length
    await update(loaded, files, host())
    expect(readSince(files, mark)).toEqual([])
    expect(loaded.entries()).toEqual(index.entries())
  })
})

describe('ScanIndex: a full update of some sources', () => {
  it('keeps the runs of the sources it was not given', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    expect(index.entries()).toHaveLength(4)
    const codex = SOURCES.filter((s) => s.runner === 'codex')
    await index.update(files, host(), codex, { now: T0, mode: 'full' })
    expect(index.entries()).toHaveLength(4)
    await index.update(files, host(), [], { now: T0, mode: 'full' })
    expect(index.entries()).toHaveLength(4)
    await update(index, files, host(), { mode: 'full' })
    expect(index.entries()).toHaveLength(4)
  })
})

describe('ScanIndex: abort and progress', () => {
  it('keeps the runs it finished when aborted, and the next update reads only the rest', async () => {
    const files = tree()
    const controller = new AbortController()
    let tick = 0
    const index = ScanIndex.fromSnapshot(null)
    const run = update(index, files, host(), {
      signal: controller.signal,
      clock: () => (tick += 1000),
      onProgress: (p) => {
        if (p.runsIndexed >= 1 && p.bytesDone > 0) controller.abort()
      },
    })
    await expect(run).rejects.toThrow()
    const kept = index.entries().map((e) => e.runId)
    expect(kept.length).toBeGreaterThanOrEqual(1)
    expect(kept.length).toBeLessThan(4)

    const mark = files.reads.length
    await update(index, files, host())
    expect(index.entries()).toHaveLength(4)
    const keptFiles = kept.flatMap((id) => (index.entry(id)?.fileFingerprints ?? []).map((f) => f.path))
    for (const path of readSince(files, mark)) expect(keptFiles).not.toContain(path)
  })

  it('after an abort, every project with runs already has its galaxy center', async () => {
    const files = tree()
    const controller = new AbortController()
    let tick = 0
    const index = ScanIndex.fromSnapshot(null)
    const run = update(index, files, host(), {
      signal: controller.signal,
      clock: () => (tick += 1000),
      onProgress: (p) => {
        if (p.runsIndexed >= 1 && p.bytesDone > 0) controller.abort()
      },
    })
    await expect(run).rejects.toThrow()
    const withRuns = new Set(index.entries().map((e) => e.projectId))
    expect(withRuns.size).toBeGreaterThan(0)
    const slots = new Set((index.snapshot().layout ?? []).map((row) => row.projectId))
    for (const id of withRuns) expect(slots.has(id)).toBe(true)
  })

  it('after an abort, a snapshot and a fresh index still finish every run', async () => {
    const files = tree()
    const controller = new AbortController()
    let tick = 0
    const index = ScanIndex.fromSnapshot(null)
    const run = update(index, files, host(), {
      signal: controller.signal,
      clock: () => (tick += 1000),
      /* stop once Codex's heads are read and its run is placed, before it is assembled */
      onProgress: (p) => {
        if (p.sourceId === sourceId('codex-local') && p.bytesTotal !== null && p.bytesDone === 0) controller.abort()
      },
    })
    await expect(run).rejects.toThrow()
    const kept = index.entries().length
    expect(kept).toBeLessThan(4)

    const relaunched = ScanIndex.fromSnapshot(scanIndexSnapshotOf(JSON.parse(JSON.stringify(index.snapshot()))))
    expect(relaunched.entries()).toHaveLength(kept)
    await update(relaunched, files, host())
    expect(relaunched.entries()).toHaveLength(4)
  })

  it('reports progress at most ten times a second', async () => {
    const files = tree()
    const seen: ScanProgress[] = []
    const index = ScanIndex.fromSnapshot(null)
    /* a clock that never moves: only the forced reports at each phase of each source get through */
    await update(index, files, host(), { clock: () => 0, onProgress: (p) => seen.push(p) })
    expect(seen.length).toBeLessThanOrEqual(3 * SOURCES.length)
    const last = seen.filter((p) => p.sourceId === sourceId('claude-local')).at(-1)
    expect(last?.filesDone).toBe(last?.filesTotal)
    expect(last?.bytesDone).toBe(last?.bytesTotal)
    expect(last?.runsIndexed).toBe(2)
  })
})

describe('ScanIndex: sources', () => {
  it('sums each source from its files and runs', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const sums = index.sourceSummaries()
    const claude = sums.get(sourceId('claude-local'))
    // Two Claude Code runs: the main one with its sub-agent files, and the worktree run.
    expect(claude).toMatchObject({ runCount: 2, fileCount: index.snapshot().files.filter((f) => f.sourceId === sourceId('claude-local')).length })
    expect(claude?.fileCount).toBeGreaterThan(2)
    expect(claude?.totalBytes).toBeGreaterThan(0)
    expect(claude?.minStartedAt).not.toBeNull()
    expect((claude?.maxEndedAt ?? 0) >= (claude?.minStartedAt ?? 0)).toBe(true)
    expect(sums.get(sourceId('codex-local'))).toMatchObject({ runCount: 1 })
    expect(sums.get(sourceId('agy-local'))).toMatchObject({ runCount: 1 })
    expect(sums.get(sourceId('nowhere'))).toBeUndefined()
  })

  it('removeSource drops only that source, and a later update leaves it out', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const removed = index.removeSource(sourceId('claude-local'))
    expect([...removed.removedRunIds].sort()).toEqual([CLAUDE_MAIN, CLAUDE_WT].sort())
    expect(removed.removedFiles).toBe(5)
    expect(removed.changedProjectIds.length).toBeGreaterThan(0)
    expect(index.entries().map((e) => e.runId).sort()).toEqual([AGY_RUN, CODEX_RUN].sort())
    expect(index.sourceSummaries().has(sourceId('claude-local'))).toBe(false)
    expect(index.snapshot().files.every((f) => f.sourceId !== sourceId('claude-local'))).toBe(true)

    const rest = SOURCES.filter((s) => s.runner !== 'claude_code')
    const mark = files.reads.length
    await index.update(files, host(), rest, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(index.entries()).toHaveLength(2)
    expect(readSince(files, mark)).toEqual([])
    expect(index.removeSource(sourceId('claude-local')).removedRunIds).toEqual([])
  })

  it('relabelSource rewrites the label on every run of the source, and it survives a snapshot', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const changed = index.relabelSource(sourceId('claude-local'), 'studio')
    expect([...changed.changedRunIds].sort()).toEqual([CLAUDE_MAIN, CLAUDE_WT].sort())
    const labels = (i: ScanIndex): Record<string, string> =>
      Object.fromEntries(i.entries().map((e) => [e.runId, e.sourceLabel]))
    expect(labels(index)).toMatchObject({ [CLAUDE_MAIN]: 'studio', [CLAUDE_WT]: 'studio', [CODEX_RUN]: 'This PC' })
    expect(index.relabelSource(sourceId('claude-local'), 'studio').changedRunIds).toEqual([])
    const back = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    expect(labels(back)).toMatchObject({ [CLAUDE_MAIN]: 'studio', [CLAUDE_WT]: 'studio' })
  })
})

describe('ScanIndex: adoptSources (the WSL reader)', () => {
  const CLAUDE = sourceId('claude-local')
  const CODEX = sourceId('codex-local')

  it('takes the named sources from another index whole, and keeps the rest', async () => {
    const files = tree()
    // The app's index: all three sources, scanned in place.
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    // The other reader's index: Claude Code only, where the worktree run has since gone.
    files.remove(worktreeFile)
    const other = ScanIndex.fromSnapshot(null)
    await other.update(files, host(), SOURCES.filter((s) => s.id === CLAUDE), { now: T0, mode: 'incremental', verifyCopyContents: false })

    const adopted = app.adoptSources(roundTrip(other.snapshot()), [CLAUDE])
    expect(adopted.removedRunIds).toEqual([CLAUDE_WT])
    expect(adopted.changedRunIds).toEqual([])
    expect(app.entries().map((e) => e.runId).sort()).toEqual([AGY_RUN, CLAUDE_MAIN, CODEX_RUN].sort())
    expect(app.entry(CLAUDE_MAIN)).toEqual(other.entry(CLAUDE_MAIN))
    expect(app.sourceSummaries().get(CLAUDE)).toEqual(other.sourceSummaries().get(CLAUDE))
    expect(app.projects().map((p) => p.id)).toEqual(other.projects().map((p) => p.id))

    // Adopting the same snapshot again changes nothing.
    const again = app.adoptSources(other.snapshot(), [CLAUDE])
    expect(again).toMatchObject({ changedRunIds: [], removedRunIds: [], changedProjectIds: [] })
  })

  it('names a run that grew as changed, and ignores rows of sources it was not asked for', async () => {
    const files = tree()
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    const before = app.entry(CODEX_RUN)
    files.append(codexRootFile, CODEX_LINE, later(60_000))
    const other = ScanIndex.fromSnapshot(null)
    await update(other, files, host())

    const adopted = app.adoptSources(other.snapshot(), [CODEX])
    expect(adopted.changedRunIds).toEqual([CODEX_RUN])
    expect(adopted.changedProjectIds).toEqual([before?.projectId])
    expect(app.entry(CODEX_RUN)).toEqual(other.entry(CODEX_RUN))
    expect(app.entry(CODEX_RUN)).not.toEqual(before)
    // Claude Code was in the other snapshot too, but not asked for: the app's own rows stay.
    expect(app.sourceSummaries().get(CLAUDE)).toEqual(other.sourceSummaries().get(CLAUDE))
    expect(app.snapshot().files.filter((f) => f.sourceId === CLAUDE)).toHaveLength(5)
  })

  it('a later incremental update of an adopted source reads nothing new', async () => {
    const files = tree()
    const other = ScanIndex.fromSnapshot(null)
    await update(other, files, host())
    const app = ScanIndex.fromSnapshot(null)
    app.adoptSources(other.snapshot(), SOURCES.map((s) => s.id))
    const mark = files.reads.length
    const after = await update(app, files, host())
    expect(readSince(files, mark)).toEqual([])
    expect(after.changedRunIds).toEqual([])
  })

  /** The fixture tree with a positive-write Sol root, and the index an older reader saved of it: writes inside input, run priced. */
  async function olderReader(): Promise<{ readonly files: MemoryFileAccess; readonly stale: ScanIndexSnapshot }> {
    const files = tree()
    files.put(codexRootFile, readFileSync(fixtureCodexRootFile, 'utf8')
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => line.includes('"response_id":"resp-d1-2"')
        ? line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
        : line)
      .join('\n'))
    const reader = ScanIndex.fromSnapshot(null)
    await update(reader, files, host())
    const saved = roundTrip(reader.snapshot())
    const stale: ScanIndexSnapshot = {
      ...saved,
      pricesVersion: '2026-01-01',
      entries: saved.entries.map((entry) => ({
        ...entry,
        costEstimate: { kind: 'priced' as const, dollars: dollars(0.01), priceTableVersion: '2026-01-01' },
        tokensBySession: entry.tokensBySession.map((session) => session.map((part) => {
          const { cacheWriteUnknownTokens = 0, ...tokens } = part.tokens
          return { ...part, tokens: { ...tokens, inputTokens: tokens.inputTokens + cacheWriteUnknownTokens } }
        })),
      })),
    }
    return { files, stale }
  }

  const PENDING = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'Codex usage rescan pending after pricing migration' }
  const codexWaiting = (snapshot: ScanIndexSnapshot): number => snapshot.waiting.filter((w) => w.runId === CODEX_RUN).length

  it.each(['an empty index', 'an entry already pending'] as const)('adopts an older Codex index over %s as pending, and the next update rereads it', async (over) => {
    const { files, stale } = await olderReader()
    const app = ScanIndex.fromSnapshot(over === 'an empty index' ? null : stale)
    const adopted = app.adoptSources(roundTrip(stale), SOURCES.map((s) => s.id))
    expect(adopted.changedRunIds.includes(CODEX_RUN)).toBe(over === 'an empty index')

    // The same rule as loading that snapshot: Codex waits, every other runner is repriced.
    expect(app.entry(CODEX_RUN)?.costEstimate).toEqual(PENDING)
    expect(app.entries()).toEqual(ScanIndex.fromSnapshot(stale).entries())
    expect(app.entry(CLAUDE_MAIN)?.costEstimate.kind).toBe('priced')
    const saved = roundTrip(app.snapshot())
    expect(saved.entries.find((e) => e.runId === CODEX_RUN)?.costEstimate).toEqual(PENDING)
    expect(codexWaiting(saved)).toBe(3)

    const fresh = await freshEntry(files, CODEX_RUN)
    for (const index of [app, ScanIndex.fromSnapshot(saved)]) {
      const mark = files.reads.length
      await update(index, files, host())
      const reread = readSince(files, mark)
      expect(reread).toContain(codexRootFile)
      expect(reread.every((path) => path.startsWith(codexDir))).toBe(true)
      expect(index.entry(CODEX_RUN)).toEqual(fresh)
      expect(index.entry(CODEX_RUN)?.costEstimate).toMatchObject({
        kind: 'unpriced',
        why: 'cache-write retention window not recorded for gpt-5.6-sol',
      })
      expect(codexWaiting(index.snapshot())).toBe(0)
    }
  })

  it('keeps the pending markers of an adopted snapshot that was upgraded but not yet reread', async () => {
    const { files, stale } = await olderReader()
    // The other reader loaded the old index, was stopped before Codex, and saved at the current prices.
    const upgraded = roundTrip(ScanIndex.fromSnapshot(stale).snapshot())
    expect(upgraded.pricesVersion).toBe(PRICES_VERSION)

    const app = ScanIndex.fromSnapshot(null)
    app.adoptSources(upgraded, [CODEX])
    expect(app.entry(CODEX_RUN)?.costEstimate).toEqual(PENDING)
    expect(codexWaiting(app.snapshot())).toBe(3)
    await update(app, files, host())
    expect(app.entry(CODEX_RUN)).toEqual(await freshEntry(files, CODEX_RUN))
  })

  it('removes an adopted pending run whose root is gone by the next update', async () => {
    const { files, stale } = await olderReader()
    const app = ScanIndex.fromSnapshot(null)
    app.adoptSources(stale, [CODEX])
    files.remove(codexRootFile)
    const result = await update(app, files, host())
    expect(result.removedRunIds).toEqual([CODEX_RUN])
    expect(app.snapshot().entries.map((e) => e.runId)).not.toContain(CODEX_RUN)
  })
})

describe('ScanIndex: galaxy layout', () => {
  const centers = (index: ScanIndex): Record<string, { x: number; y: number }> =>
    Object.fromEntries(index.projects().map((p) => [p.id, p.galaxyCenter]))

  /** A one-line Claude Code run in `cwd`, a project no other run shares. */
  const newProjectRun = (files: MemoryFileAccess, cwd: string): void => {
    const session = '00000000-0000-4000-8000-0000000009f1'
    const line = claudeLine(session, '00000000-0000-4000-8000-0000000009f2', '2026-11-21T09:00:00.000Z').replace(
      JSON.stringify(REPO),
      JSON.stringify(cwd),
    )
    files.put(absPath(`${CLAUDE_ROOT}/${cwd.replaceAll('/', '-')}/${session}.jsonl`), line, later(5000))
  }

  it('gives each project a center once, and a saved snapshot gives the same centers back', async () => {
    const files = tree()
    newProjectRun(files, '/home/dev/projects/billing-api')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const placed = centers(index)
    const points = Object.values(placed).map((c) => `${String(c.x)},${String(c.y)}`)
    expect(points.length).toBeGreaterThan(1)
    expect(new Set(points).size).toBe(points.length)

    const saved = roundTrip(index.snapshot())
    expect(saved.layout?.map((r) => r.projectId)).toEqual(Object.keys(placed).sort())
    expect(centers(ScanIndex.fromSnapshot(saved))).toEqual(placed)
  })

  it('places the projects of an older snapshot, which has no layout, on load', async () => {
    const files = tree()
    newProjectRun(files, '/home/dev/projects/billing-api')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const { format, pricesVersion, files: logs, projects, entries, waiting } = index.snapshot()
    const old: ScanIndexSnapshot = { format, pricesVersion, files: logs, projects, entries, waiting }
    expect(centers(ScanIndex.fromSnapshot(old))).toEqual(centers(index))
  })

  it('puts a project a rescan adds clear of the others, and moves none of them', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const before = centers(index)

    newProjectRun(files, '/home/dev/projects/billing-api')
    const result = await update(index, files, host())
    const after = centers(index)
    for (const [id, c] of Object.entries(before)) expect(after[id]).toEqual(c)
    const added = Object.keys(after).filter((id) => !(id in before))
    expect(added).toHaveLength(1)
    expect(result.changedProjectIds).toContain(added[0])
    const fresh = after[added[0] ?? '']
    const radii = new Map(index.projects().map((p) => [p.id, p.galaxyRadius]))
    for (const [id, c] of Object.entries(before)) {
      const gap = Math.hypot((fresh?.x ?? 0) - c.x, (fresh?.y ?? 0) - c.y) - (radii.get(id as never) ?? 0) - (radii.get(added[0] as never) ?? 0)
      expect(gap).toBeGreaterThan(0)
    }
  })

  it('keeps the slot of a project whose runs all left, so nothing closes in', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    newProjectRun(files, '/home/dev/projects/billing-api')
    await update(index, files, host())
    const before = index.snapshot().layout ?? []
    files.remove(absPath(`${CLAUDE_ROOT}/-home-dev-projects-billing-api/00000000-0000-4000-8000-0000000009f1.jsonl`))
    await update(index, files, host())
    expect(index.projects().length).toBe(before.length - 1)
    expect(index.snapshot().layout).toEqual(before)
  })
})

describe('openRun', () => {
  it('reads each runner in full and agrees with the index entry', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    for (const id of [CLAUDE_MAIN, CODEX_RUN, AGY_RUN]) {
      const entry = index.entry(id)
      const seen: number[] = []
      const opened = await index.openRun(files, host(), id, SOURCES, { now: T0, onBytes: (done, total) => seen.push(done / total) })
      if (opened.kind !== 'open') throw new Error(`${id}: ${opened.kind}`)
      const { run, steps, subAgents } = opened.record
      expect({ steps: run.stepCount, subAgents: run.subAgentCount, turns: run.turnCount, waits: run.waitCount, tokens: run.tokensTotal }, id).toEqual({
        steps: entry?.stepCount,
        subAgents: entry?.subAgentCount,
        turns: entry?.turnCount,
        waits: entry?.waitCount,
        tokens: entry?.tokensTotal,
      })
      // keep: 'full' keeps every step; the index holds only counts.
      expect(steps, id).toHaveLength(run.stepCount)
      expect(subAgents, id).toHaveLength(run.subAgentCount)
      expect(opened.files.map((f) => f.path).sort(), id).toEqual([...(entry?.fileFingerprints.map((f) => f.path) ?? [])].sort())
      expect(seen.at(-1), id).toBe(1)
      expect(opened.bytes, id).toBe(opened.files.reduce((n, f) => n + f.sizeBytes, 0))
    }
  })

  it.each([CLAUDE_MAIN, CODEX_RUN, AGY_RUN])('reads multiple transcripts in flight for %s', async (id) => {
    const files = tree()
    if (id === CLAUDE_MAIN) {
      const child = new TextDecoder().decode(await files.readRange(claudeSubFile, 0, 1024 * 1024))
      for (let i = 0; i < 20; i += 1) {
        const agent = `a000000000000${String(200 + i)}`
        files.put(absPath(claudeSubFile.replace('a0000000000000101', agent)), child.replaceAll('a0000000000000101', agent))
      }
    }
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const expected = await index.openRun(files, host(), id, SOURCES, { now: T0 })
    let active = 0
    let peak = 0
    const opened = await index.openRun({
      ...files,
      async readRange(path, offset, length) {
        if (length !== 1024 * 1024) return files.readRange(path, offset, length)
        active += 1
        peak = Math.max(peak, active)
        try {
          await new Promise((resolve) => setTimeout(resolve, 1))
          return await files.readRange(path, offset, length)
        } finally {
          active -= 1
        }
      },
    }, host(), id, SOURCES, { now: T0 })
    expect(opened).toEqual(expected)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(16)
  })

  it('says missing when the root file is gone, and not-found for an unknown run', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    expect(await index.openRun(files, host(), runId('claude_code:nope'), SOURCES, { now: T0 })).toEqual({ kind: 'not-found' })
    files.remove(claudeRootFile)
    expect(await index.openRun(files, host(), CLAUDE_MAIN, SOURCES, { now: T0 })).toEqual({ kind: 'missing', path: claudeRootFile })
    // The index keeps the run: only a scan removes it.
    expect(index.entry(CLAUDE_MAIN)).not.toBeNull()
  })

  it("keeps where each step's lines are, and reads its output and diff again from them alone", async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const seen = { steps: 0, outputs: 0, longer: 0, diffs: 0 }
    for (const id of [CLAUDE_MAIN, CODEX_RUN, AGY_RUN]) {
      const opened = await index.openRun(files, host(), id, SOURCES, { now: T0 })
      if (opened.kind !== 'open') throw new Error(`${id}: ${opened.kind}`)
      expect(opened.sources.size, id).toBe(opened.record.steps.length)
      for (const step of opened.record.steps) {
        const source = opened.sources.get(step.id)
        if (source === undefined) throw new Error(`${id}: no source for a step`)
        const detail = await readStepDetail(files, source)
        if (detail === null) throw new Error(`${id}: the call line did not hold the call`)
        seen.steps += 1
        if (step.outputPreview !== null && step.outputPreview !== undefined) {
          // The record keeps the first 400 characters; the detail starts with them.
          expect(detail.output?.startsWith(step.outputPreview), id).toBe(true)
          seen.outputs += 1
          if ((detail.output?.length ?? 0) > step.outputPreview.length) seen.longer += 1
        } else if (step.endedAt !== null) {
          expect(detail.output ?? null, id).toBeNull()
        }
        if (step.category === 'Edit') {
          expect(detail.diff, id).not.toBeNull()
          seen.diffs += 1
        } else {
          expect(detail.diff, id).toBeNull()
        }
      }
    }
    expect(seen.steps).toBeGreaterThan(10)
    expect(seen.outputs).toBeGreaterThan(5)
    expect(seen.diffs).toBeGreaterThan(0)
  })

  it('opens a run without its sub-agent file when only that file is gone', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    files.remove(claudeSubFile)
    const opened = await index.openRun(files, host(), CLAUDE_MAIN, SOURCES, { now: T0 })
    if (opened.kind !== 'open') throw new Error(opened.kind)
    expect(opened.files.map((f) => f.path)).not.toContain(claudeSubFile)
  })
})
