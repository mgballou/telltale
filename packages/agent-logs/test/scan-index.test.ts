/**
 * The scan index: one entry per run, and a second scan that reads
 * only what moved. The trees are built in memory from the fictional fixtures
 * under `fixtures/runs/`, so every read is recorded.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgySummaryRow } from '../src/agy-head.js'
import { FileAccessError } from '../src/errors.js'
import type { FileAccess } from '../src/file-access.js'
import type { AbsPath, Instant, RunId, SourceId } from '../src/primitives.js'
import { absPath, dollars, instant, runId, sourceId } from '../src/primitives.js'
import { PRICES_VERSION } from '../src/pricing.js'
import type { ScanHost, ScanIndexSnapshot, ScanProgress, ScanUpdate } from '../src/scan-index.js'
import { SCAN_INDEX_FORMAT, ScanIndex, WARM_RUNS, scanIndexSnapshotOf } from '../src/scan-index.js'
import { HeadCache } from '../src/head-cache.js'
import { RunAssembler } from '../src/assemble/run-assembler.js'
import { readStepDetail } from '../src/assemble/step-detail.js'
import type { Source } from '../src/types/source.js'
import type { MemoryFileAccess } from './memory-file-access.js'
import type { StoredCopies } from '../src/storage/stored-files.js'
import { withStoredCopies } from '../src/storage/stored-files.js'
import type { StoredCopy } from '../src/storage/manifest.js'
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

/** `count` more one-file Claude Code runs, each a copy of the fixture run under a session of its own. */
function addClaudeRuns(files: MemoryFileAccess, count: number): void {
  const template = readFileSync(join(FIXTURES, 'claude', SLUG, '00000000-0000-4000-8000-000000000101.jsonl'), 'utf8')
  for (let i = 0; i < count; i += 1) {
    const tail = String(1000 + i).padStart(12, '0')
    const session = `00000000-0000-4000-8000-${tail}`
    files.put(absPath(`${CLAUDE_ROOT}/${SLUG}/${session}.jsonl`), template.replaceAll('000000000101', tail))
  }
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
      // Layout fixtures beside REPO are distinct repositories.
      if (cwd === WORKTREE) return Promise.resolve(absPath(`${REPO}/.git`))
      return Promise.resolve(cwd.startsWith(REPO.slice(0, REPO.lastIndexOf('/') + 1)) ? absPath(`${cwd}/.git`) : null)
    },
    agySummaries(): Promise<readonly AgySummaryRow[]> {
      agyCalls.push('rows')
      return Promise.resolve(AGY_ROWS)
    },
  }
}

const update = (
  index: ScanIndex,
  files: FileAccess,
  h: ScanHost,
  extra: { mode?: 'incremental' | 'full'; verifyCopyContents?: boolean; signal?: AbortSignal; onProgress?: (p: ScanProgress) => void; clock?: () => number } = {},
): Promise<ScanUpdate> =>
  index.update(files, h, SOURCES, { now: T0, mode: extra.mode ?? 'incremental', verifyCopyContents: false, ...extra })

/** Paths read since `mark`, each once. */
const readSince = (files: MemoryFileAccess, mark: number): readonly string[] =>
  [...new Set(files.reads.slice(mark).map((r) => r.path))].sort()

const projectRootOfRun = (index: ScanIndex, id: RunId): string | null | undefined => {
  const projectId = index.entry(id)?.projectId
  return index.projects().find((project) => project.id === projectId)?.repoRoot
}

function withoutRootCwds(snapshot: ScanIndexSnapshot): ScanIndexSnapshot {
  return {
    ...snapshot,
    entries: snapshot.entries.map((entry) => {
      const older = { ...entry }
      delete older.rootCwd
      return older
    }),
  }
}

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

/** A fictional Claude run at an arbitrary path, used to exercise project grouping. */
function putClaudeRun(files: MemoryFileAccess, cwd: string, suffix: string, folder = cwd.replaceAll('/', '-')): RunId {
  const session = `00000000-0000-4000-8000-000000000${suffix}`
  const uuid = `00000000-0000-4000-8000-000000001${suffix}`
  const line = claudeLine(session, uuid, '2026-11-21T09:00:00.000Z').replace(JSON.stringify(REPO), JSON.stringify(cwd))
  files.put(absPath(`${CLAUDE_ROOT}/${folder}/${session}.jsonl`), line, later(Number.parseInt(suffix, 16)))
  return runId(`claude_code:${session}`)
}

/** A fresh index's entry for `id` over the same files: what an incremental result must equal. */
async function freshEntry(files: MemoryFileAccess, id: RunId): Promise<unknown> {
  const index = ScanIndex.fromSnapshot(null)
  await update(index, files, host())
  return index.entry(id)
}

/* ------------------------------------------------------------------ tests -- */

describe('ScanIndex: the first scan', () => {
  it('stats the first pass over the files more than one and at most 16 at a time', async () => {
    const base = tree()
    addClaudeRuns(base, 24)
    const statted = new Set<AbsPath>()
    let inFlight = 0
    let peak = 0
    const files: FileAccess = {
      async stat(path) {
        // Reading heads stats a log again, several at once, so only each log's first stat counts.
        if (!path.endsWith('.jsonl') || statted.has(path)) return base.stat(path)
        statted.add(path)
        inFlight += 1
        peak = Math.max(peak, inFlight)
        try {
          await Promise.resolve()
          return await base.stat(path)
        } finally {
          inFlight -= 1
        }
      },
      list: (path) => base.list(path),
      readRange: (path, offset, length) => base.readRange(path, offset, length),
    }
    await update(ScanIndex.fromSnapshot(null), files, host())

    expect(statted.size).toBeGreaterThan(16)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(16)
  })

  it('reads independent heads concurrently and keeps the same entries', async () => {
    const base = tree()
    let readsInFlight = 0
    let readPeak = 0
    const files: FileAccess = {
      stat: (path) => base.stat(path),
      list: (path) => base.list(path),
      async readRange(path, offset, length) {
        readsInFlight += 1
        readPeak = Math.max(readPeak, readsInFlight)
        try {
          await Promise.resolve()
          return await base.readRange(path, offset, length)
        } finally {
          readsInFlight -= 1
        }
      },
    }
    const index = ScanIndex.fromSnapshot(null)
    const result = await update(index, files, host())

    expect(readPeak).toBeGreaterThan(1)
    expect(base.reads.filter((read) => read.path === claudeRootFile)).toHaveLength(1)
    expect(index.entries().map((entry) => entry.runId).sort()).toEqual([AGY_RUN, CLAUDE_MAIN, CLAUDE_WT, CODEX_RUN].sort())
    expect(result.problems).toEqual([])
  })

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

  it('bounds warm assemblers while a first scan commits many runs', async () => {
    const files = tree()
    addClaudeRuns(files, WARM_RUNS + 8)

    const index = ScanIndex.fromSnapshot(null)
    // The end of an update trims the warm runs too, so the final size says nothing about the scan itself.
    // The size just before each insertion is what the commit before it left behind.
    const warm = index._warm
    const sizes: number[] = []
    const set = warm.set.bind(warm)
    vi.spyOn(warm, 'set').mockImplementation((run, value) => {
      sizes.push(warm.size)
      return set(run, value)
    })
    await update(index, files, host())
    sizes.push(warm.size)

    expect(index.entries().filter((entry) => entry.runner === 'claude_code')).toHaveLength(WARM_RUNS + 10)
    expect(sizes.length).toBeGreaterThan(WARM_RUNS + 10)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(WARM_RUNS)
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

  it('groups git-less one-off folders by their parent and keeps each run in the project', async () => {
    const files = tree()
    const firstRun = putClaudeRun(files, '/tmp/one-off-a', 'a01')
    const secondRun = putClaudeRun(files, '/tmp/one-off-b', 'a02')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    const project = index.projects().find((candidate) => candidate.repoRoot === '/tmp')
    expect(project).toMatchObject({ name: 'tmp', worktreePaths: ['/tmp/one-off-a', '/tmp/one-off-b'] })
    expect(index.entry(firstRun)?.projectId).toBe(project?.id)
    expect(index.entry(secondRun)?.projectId).toBe(project?.id)
    expect(index.projects().find((candidate) => candidate.name === 'example-app')).toBeDefined()
  })

  it('treats backslashes as ordinary characters in POSIX paths', async () => {
    const files = tree()
    const firstRun = putClaudeRun(files, '/tmp/one\\off', 'a06', '-tmp-posix-backslash-a06')
    const secondRun = putClaudeRun(files, '/tmp/two', 'a07')
    const thirdRun = putClaudeRun(files, '/tmp/\\', 'a13', '-tmp-posix-backslash-a13')
    const h = host()
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, h)

    const projects = index.projects().filter((candidate) => candidate.repoRoot === '/tmp')
    expect(projects).toHaveLength(1)
    expect(projects[0]?.worktreePaths).toEqual(['/tmp/\\', '/tmp/one\\off', '/tmp/two'])
    expect(index.entry(thirdRun)?.projectId).toBe(projects[0]?.id)
    expect(index.entry(firstRun)?.projectId).toBe(projects[0]?.id)
    expect(index.entry(secondRun)?.projectId).toBe(projects[0]?.id)
  })

  it('keeps a run when the parent folder has trailing whitespace', async () => {
    const files = tree()
    const run = putClaudeRun(files, '/tmp/team /leaf', 'a08')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    expect(index.projects().flatMap((project) => project.worktreePaths)).toContain('/tmp/team /leaf')
    expect(index.entry(run)?.projectId).toBe(index.projects().find((candidate) => candidate.repoRoot === '/tmp')?.id)
  })

  it('keeps UNC share roots as separate projects', async () => {
    const files = tree()
    const alphaRun = putClaudeRun(files, '\\\\server\\alpha', 'a09', '-unc-alpha-a09')
    const betaRun = putClaudeRun(files, '\\\\server\\beta', 'a10', '-unc-beta-a10')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())

    const alpha = index.projects().find((candidate) => candidate.repoRoot === '\\\\server\\alpha')
    const beta = index.projects().find((candidate) => candidate.repoRoot === '\\\\server\\beta')
    expect(alpha).toBeDefined()
    expect(beta).toBeDefined()
    expect(alpha?.id).not.toBe(beta?.id)
    expect(index.entry(alphaRun)?.projectId).toBe(alpha?.id)
    expect(index.entry(betaRun)?.projectId).toBe(beta?.id)
  })

  it('retries failed Git lookups without rereading logs, including after restoring a snapshot', async () => {
    const files = tree()
    const firstRun = putClaudeRun(files, '/tmp/repo-one', 'a11')
    const secondRun = putClaudeRun(files, '/tmp/repo-two', 'a12')
    const unavailable: ScanHost = {
      ...host(),
      gitCommonDir: () => Promise.reject(new Error('git batch unavailable')),
    }
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, unavailable)
    expect(projectRootOfRun(first, firstRun)).toBe('/tmp/repo-one')
    expect(projectRootOfRun(first, secondRun)).toBe('/tmp/repo-two')

    const failedAgain = vi.fn((cwd: AbsPath) => unavailable.gitCommonDir(cwd))
    let mark = files.reads.length
    await update(first, files, { ...unavailable, gitCommonDir: failedAgain })
    expect(failedAgain).toHaveBeenCalledWith('/tmp/repo-one')
    expect(readSince(files, mark)).toEqual([])

    const restored = ScanIndex.fromSnapshot(roundTrip(first.snapshot()))
    const recovered: ScanHost = {
      ...host(),
      // Not where the failed scan guessed, so a saved guess cannot pass.
      gitCommonDir: (cwd) => Promise.resolve(absPath(`/mnt${cwd}/.git`)),
    }
    mark = files.reads.length
    const result = await update(restored, files, recovered)
    expect(readSince(files, mark)).toEqual([])
    expect(result.changedRunIds).toEqual(expect.arrayContaining([firstRun, secondRun]))

    expect(projectRootOfRun(restored, firstRun)).toBe('/mnt/tmp/repo-one')
    expect(projectRootOfRun(restored, secondRun)).toBe('/mnt/tmp/repo-two')

    await update(first, files, recovered)
    const growing = first.entry(firstRun)
    if (growing === null) throw new Error('missing warm fixture')
    files.append(growing.rootFilePath, '\n', later(100))
    await update(first, files, recovered)
    expect(projectRootOfRun(first, firstRun)).toBe('/mnt/tmp/repo-one')
  })

  it('keeps a recovered cwd only in its repository across a second reload', async () => {
    const files = tree()
    const oneOff = putClaudeRun(files, '/tmp/one-off', 'a14')
    const repo = putClaudeRun(files, '/tmp/subrepo', 'a15')
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, { ...host(), gitCommonDir: () => Promise.reject(new Error('git timed out')) })

    const restored = ScanIndex.fromSnapshot(roundTrip(first.snapshot()))
    const recovered = host()
    await update(restored, files, {
      ...recovered,
      gitCommonDir: (cwd) => cwd === '/tmp/subrepo' ? Promise.resolve(absPath('/mnt/canonical/.git')) : recovered.gitCommonDir(cwd),
    })
    expect(projectRootOfRun(restored, oneOff)).toBe('/tmp')
    expect(projectRootOfRun(restored, repo)).toBe('/mnt/canonical')
    expect(restored.projects().find((p) => p.repoRoot === '/tmp')?.worktreePaths).toEqual(['/tmp/one-off'])
    expect(restored.projects().find((p) => p.repoRoot === '/mnt/canonical')?.worktreePaths).toEqual(['/tmp/subrepo'])

    const again = ScanIndex.fromSnapshot(roundTrip(restored.snapshot()))
    const added = putClaudeRun(files, '/tmp/subrepo', 'a16')
    const cached = host()
    await update(again, files, cached)
    expect(cached.gitCalls).not.toContain('/tmp/subrepo')
    expect(projectRootOfRun(again, added)).toBe('/mnt/canonical')
  })

  it('takes a folder out of its old project when it adopts a corrected snapshot', async () => {
    const files = tree()
    putClaudeRun(files, '/tmp/one', 'a17')
    putClaudeRun(files, '/tmp/two', 'a18')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const cwdsOf = (of: ScanIndex, root: string): readonly string[] | undefined => of.projects().find((p) => p.repoRoot === root)?.worktreePaths
    expect(cwdsOf(index, '/tmp')).toEqual(['/tmp/one', '/tmp/two'])

    const base = host()
    const other = ScanIndex.fromSnapshot(null)
    await update(other, files, {
      ...base,
      gitCommonDir: (cwd) => cwd === '/tmp/two' ? Promise.resolve(absPath('/mnt/canonical/.git')) : base.gitCommonDir(cwd),
    })
    index.adoptSources(roundTrip(other.snapshot()), SOURCES.map((s) => s.id))
    expect(cwdsOf(index, '/tmp')).toEqual(['/tmp/one'])
    expect(cwdsOf(index, '/mnt/canonical')).toEqual(['/tmp/two'])

    const again = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    const added = putClaudeRun(files, '/tmp/two', 'a19', 'later')
    const cached = host()
    await update(again, files, cached)
    expect(cached.gitCalls).not.toContain('/tmp/two')
    expect(projectRootOfRun(again, added)).toBe('/mnt/canonical')
  })

  it.each(['current', 'older'] as const)('moves a retained copy with its folder when adopting over a %s snapshot', async (format) => {
    const files = tree()
    const retained = putClaudeRun(files, '/tmp/two', 'a20')
    const visible = putClaudeRun(files, '/tmp/two', 'a21')
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const saved = first.snapshot()
    const index = format === 'current' ? first : ScanIndex.fromSnapshot(roundTrip(withoutRootCwds(saved)))
    const before = first.entry(retained)
    const file = saved.files.find((item) => item.path === before?.rootFilePath)
    if (before === null || file === undefined) throw new Error('missing retained fixture')
    const copy: StoredCopy = {
      stored: 'fictional.jsonl',
      original: file.path,
      sourceId: file.sourceId,
      runner: file.runner,
      runId: retained,
      cwds: file.cwds,
      sizeBytes: file.sizeBytes,
      mtimeMs: file.mtimeMs,
      complete: true,
    }
    const copyBytes = await files.readRange(file.path, 0, file.sizeBytes)
    const readCopy = vi.fn((_copy: StoredCopy, offset: number, length: number) => Promise.resolve(copyBytes.slice(offset, offset + length)))
    const copies: StoredCopies = {
      copyOf: (path) => path === file.path ? copy : null,
      statCopyOf: (path) => path === file.path ? { sizeBytes: copy.sizeBytes, mtimeMs: copy.mtimeMs, isDirectory: false } : null,
      readCopy,
      entriesIn: () => null,
    }
    files.remove(file.path)

    const other = ScanIndex.fromSnapshot(null)
    const base = host()
    await update(other, files, {
      ...base,
      gitCommonDir: (cwd) => cwd === '/tmp/two' ? Promise.resolve(absPath('/mnt/canonical/.git')) : base.gitCommonDir(cwd),
    })
    const adopted = await index.adoptSourcesWithCopies(roundTrip(other.snapshot()), SOURCES, copies, { retain: (path) => path === file.path })
    if (format === 'current') expect(readCopy).not.toHaveBeenCalled()
    else expect(readCopy).toHaveBeenCalled()
    const projectId = other.entry(visible)?.projectId
    expect(projectRootOfRun(index, retained)).toBe('/mnt/canonical')
    expect(index.entry(retained)).toEqual({ ...before, projectId, projectName: 'canonical' })
    expect(adopted.changedRunIds).toEqual(expect.arrayContaining([retained, visible]))
    expect(adopted.changedProjectIds).toEqual(expect.arrayContaining([before.projectId, projectId]))
    expect(adopted.removedRunIds).not.toContain(retained)
  })

  it('keeps a removed worktree in its repository when upgrading an older snapshot', async () => {
    const files = tree()
    const cwd = '/worktrees/feature-one'
    const root = '/repositories/example-app'
    const run = putClaudeRun(files, cwd, 'a23')
    const base = host()
    const initial = ScanIndex.fromSnapshot(null)
    await update(initial, files, {
      ...base,
      gitCommonDir: (path) => path === cwd ? Promise.resolve(absPath(root + '/.git')) : base.gitCommonDir(path),
    })
    expect(projectRootOfRun(initial, run)).toBe(root)

    const restored = ScanIndex.fromSnapshot(roundTrip(withoutRootCwds(initial.snapshot())))
    const git = vi.fn((path: AbsPath) => path === cwd ? Promise.resolve(null) : base.gitCommonDir(path))
    await update(restored, files, { ...base, gitCommonDir: git })
    expect(projectRootOfRun(restored, run)).toBe(root)
    expect(git).not.toHaveBeenCalledWith(cwd)

    const again = ScanIndex.fromSnapshot(roundTrip(restored.snapshot()))
    expect(projectRootOfRun(again, run)).toBe(root)
    expect(again.projects().find((project) => project.repoRoot === root)?.worktreePaths).toEqual([cwd])
  })

  it('keeps a Git-confirmed parent from an older snapshot when the recheck fails', async () => {
    const files = tree()
    const cwd = '/repositories/example-app/ui'
    const root = '/repositories/example-app'
    const run = putClaudeRun(files, cwd, 'a24')
    const base = host()
    const initial = ScanIndex.fromSnapshot(null)
    await update(initial, files, {
      ...base,
      gitCommonDir: (path) => path === cwd ? Promise.resolve(absPath(root + '/.git')) : base.gitCommonDir(path),
    })
    expect(projectRootOfRun(initial, run)).toBe(root)

    const restored = ScanIndex.fromSnapshot(roundTrip(withoutRootCwds(initial.snapshot())))
    const git = vi.fn((path: AbsPath) => path === cwd ? Promise.reject(new Error('Git unavailable')) : base.gitCommonDir(path))
    await update(restored, files, { ...base, gitCommonDir: git })
    expect(git).toHaveBeenCalledWith(cwd)
    expect(projectRootOfRun(restored, run)).toBe(root)

    const again = ScanIndex.fromSnapshot(roundTrip(restored.snapshot()))
    expect(projectRootOfRun(again, run)).toBe(root)
    expect(again.projects().find((project) => project.repoRoot === root)?.worktreePaths).toEqual([cwd])
  })

  it('groups an unsupported Windows worktree by name', async () => {
    const files = tree()
    const cwd = 'C:\\src\\.worktrees\\app-one'
    const run = putClaudeRun(files, cwd, 'a25', 'fictional-windows-worktree')
    const base = host()
    const initial = ScanIndex.fromSnapshot(null)
    await update(initial, files, {
      ...base,
      gitCommonDir: (path) => path === cwd ? Promise.resolve('unsupported') : base.gitCommonDir(path),
    })
    expect(projectRootOfRun(initial, run)).toBe('C:\\src\\app')
  })

  it('rechecks an older snapshot’s unsupported folder instead of keeping parent grouping', async () => {
    const files = tree()
    const cwd = 'C:\\sandbox\\notes'
    const run = putClaudeRun(files, cwd, 'a22', 'fictional-windows-notes')
    const initial = ScanIndex.fromSnapshot(null)
    await update(initial, files, host())
    expect(projectRootOfRun(initial, run)).toBe('C:\\sandbox')

    const snapshot = initial.snapshot()
    const restored = ScanIndex.fromSnapshot(roundTrip(withoutRootCwds(snapshot)))
    const base = host()
    const git = vi.fn((path: AbsPath) => path === cwd ? Promise.resolve('unsupported' as const) : base.gitCommonDir(path))
    await update(restored, files, { ...base, gitCommonDir: git })
    expect(projectRootOfRun(restored, run)).toBe(cwd)
    expect(git).toHaveBeenCalledWith(cwd)

    git.mockClear()
    const again = ScanIndex.fromSnapshot(roundTrip(restored.snapshot()))
    const mark = files.reads.length
    await update(again, files, { ...base, gitCommonDir: git })
    expect(git).not.toHaveBeenCalledWith(cwd)
    expect(readSince(files, mark)).toEqual([])
    expect(projectRootOfRun(again, run)).toBe(cwd)
  })

  it('retries a failed legacy parent recheck after reopening the snapshot without reading the log', async () => {
    const files = tree()
    const cwd = 'C:\\sandbox\\notes'
    const parent = 'C:\\sandbox'
    const run = putClaudeRun(files, cwd, 'a26', 'fictional-windows-retry')
    const base = host()
    const initial = ScanIndex.fromSnapshot(null)
    await update(initial, files, base)
    expect(projectRootOfRun(initial, run)).toBe(parent)

    const restored = ScanIndex.fromSnapshot(roundTrip(withoutRootCwds(initial.snapshot())))
    const fail = vi.fn((path: AbsPath) => path === cwd ? Promise.reject(new Error('Git unavailable')) : base.gitCommonDir(path))
    await update(restored, files, { ...base, gitCommonDir: fail })
    expect(fail).toHaveBeenCalledWith(cwd)
    expect(projectRootOfRun(restored, run)).toBe(parent)

    const again = ScanIndex.fromSnapshot(roundTrip(restored.snapshot()))
    expect(projectRootOfRun(again, run)).toBe(parent)
    const mark = files.reads.length
    const git = vi.fn((path: AbsPath) => path === cwd ? Promise.resolve('unsupported' as const) : base.gitCommonDir(path))
    const updateResult = await update(again, files, { ...base, gitCommonDir: git })
    expect(git).toHaveBeenCalledWith(cwd)
    expect(readSince(files, mark)).toEqual([])
    expect(projectRootOfRun(again, run)).toBe(cwd)
    expect(updateResult.changedRunIds).toContain(run)
    expect(again.snapshot().pendingGitCwds).toBeUndefined()
  })

  it('files .worktrees folders by name while Git cannot be asked, and saves nothing', async () => {
    const files = tree()
    const alpha = putClaudeRun(files, '/tmp/.worktrees/app-alpha', 'a1a')
    const beta = putClaudeRun(files, '/tmp/.worktrees/app-beta', 'a1b')
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, { ...host(), gitCommonDir: () => Promise.reject(new Error('git timed out')) })
    expect(projectRootOfRun(first, alpha)).toBe('/tmp/app')
    expect(projectRootOfRun(first, beta)).toBe('/tmp/app')
    expect(first.projects().find((p) => p.repoRoot === '/tmp/app')?.worktreePaths).toEqual([])

    const restored = ScanIndex.fromSnapshot(roundTrip(first.snapshot()))
    await update(restored, files, { ...host(), gitCommonDir: (cwd) => Promise.resolve(absPath(`${cwd}/.git`)) })
    expect(projectRootOfRun(restored, alpha)).toBe('/tmp/.worktrees/app-alpha')
    expect(projectRootOfRun(restored, beta)).toBe('/tmp/.worktrees/app-beta')
  })

  it('keeps a run grouped when its log moves between folders', async () => {
    const files = tree()
    const run = putClaudeRun(files, '/tmp/one-off-a', 'a03')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const before = index.entry(run)
    expect(before).toBeDefined()

    const path = before?.rootFilePath
    if (path === undefined) throw new Error('the fictional run had no root file')
    const sourceText = new TextDecoder().decode(await files.readRange(path, 0, 1 << 20))
    const movedPath = absPath(path.replace('/-tmp-one-off-a/', '/-tmp-one-off-b/'))
    files.remove(path)
    files.put(movedPath, sourceText.replaceAll('/tmp/one-off-a', '/tmp/one-off-b'), later(9000))
    await update(index, files, host())

    const project = index.projects().find((candidate) => candidate.repoRoot === '/tmp')
    expect(index.entry(run)?.projectId).toBe(project?.id)
    expect(project?.worktreePaths).toEqual(['/tmp/one-off-a', '/tmp/one-off-b'])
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

  it.each([13, SCAN_INDEX_FORMAT + 1])('starts over when the snapshot has format %i', async (format) => {
    const files = tree()
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const stale = { ...roundTrip(first.snapshot()), format }

    const second = ScanIndex.fromSnapshot(stale)
    expect(second.entries()).toEqual([])
    const mark = files.reads.length
    await update(second, files, host())
    expect(readSince(files, mark)).toContain(codexRootFile)
    expect(second.entries()).toHaveLength(4)
  })

  it('rescans an older project mapping after the scan index format changes', async () => {
    const files = tree()
    putClaudeRun(files, '/tmp/one-off-a', 'a04')
    putClaudeRun(files, '/tmp/one-off-b', 'a05')
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const oldFormat = { ...roundTrip(first.snapshot()), format: 7 }

    const second = ScanIndex.fromSnapshot(oldFormat)
    expect(second.entries()).toEqual([])
    const mark = files.reads.length
    await update(second, files, host())
    expect(readSince(files, mark)).toContain(claudeRootFile)
    expect(second.projects().find((candidate) => candidate.repoRoot === '/tmp')?.worktreePaths).toEqual([
      '/tmp/one-off-a',
      '/tmp/one-off-b',
    ])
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
  it('scans short and long Astra calls and marks a write with unknown retention', async () => {
    const files = memoryFileAccess(T0)
    const session = '00000000-0000-4000-8000-000000000302'
    const name = `rollout-2026-12-27T11-00-00-${session}.jsonl`
    const fixture = new URL(`../fixtures/pricing/codex/2026/12/27/${name}`, import.meta.url)
    files.put(absPath(`${CODEX_ROOT}/2026/12/27/${name}`), readFileSync(fixture))
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const id = runId(`codex:${session}`)
    const cost = index.entry(id)?.costEstimate
    expect(cost).toMatchObject({
      kind: 'unpriced', why: 'cache-write retention window not recorded for gpt-6.3-astra',
    })
    // $0.128 for 2,000 input, 270,000 reads and 100 output at short rates.
    // $0.254016 for 2,001 input, 270,000 reads and 100 output at long rates.
    expect(cost?.kind === 'unpriced' ? cost.partialDollars : NaN).toBeCloseTo(0.382016, 12)
    const repriced = ScanIndex.fromSnapshot(roundTrip({ ...index.snapshot(), pricesVersion: '2026-12-11' }))
    expect(repriced.entry(id)?.costEstimate).toEqual(cost)
  })



  it('rereads a model-total snapshot and keeps mixed prompt pricing on later table updates', async () => {
    const files = memoryFileAccess(T0)
    const session = '00000000-0000-4000-8000-000000000301'
    const path = absPath(`${CLAUDE_ROOT}/${SLUG}/${session}.jsonl`)
    const fixture = new URL(`../fixtures/pricing/claude/${SLUG}/${session}.jsonl`, import.meta.url)
    files.put(path, readFileSync(fixture))
    const id = runId(`claude_code:${session}`)
    const fresh = ScanIndex.fromSnapshot(null)
    await update(fresh, files, host())
    const saved = fresh.snapshot()
    const old = roundTrip({
      ...saved,
      format: 12,
      pricesVersion: '2026-12-11',
      entries: saved.entries.map((entry) => ({ ...entry, tokensBySession: [entry.tokensByModel] })),
    })
    const upgraded = ScanIndex.fromSnapshot(old)
    expect(upgraded.entry(id)?.costEstimate).toMatchObject({
      kind: 'unmeasured', why: 'pricing rescan pending to recover per-call usage',
    })
    const mark = files.reads.length
    await update(upgraded, files, host())
    expect(readSince(files, mark)).toContain(path)
    const cost = upgraded.entry(id)?.costEstimate
    expect(cost?.kind === 'priced' ? cost.dollars : NaN).toBeCloseTo(0.1187005, 10)

    const repriced = ScanIndex.fromSnapshot(roundTrip({ ...upgraded.snapshot(), pricesVersion: '2026-12-11' }))
    expect(repriced.entry(id)?.costEstimate).toEqual(cost)
    const repriceMark = files.reads.length
    await update(repriced, files, host())
    expect(readSince(files, repriceMark)).toEqual([])
  })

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
      format: 12,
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
    expect(upgraded.entry(CODEX_RUN)?.costEstimate.kind).toBe('unmeasured')
    expect(upgraded.snapshot().entries.find((entry) => entry.runId === CODEX_RUN)?.pricingRescanPending).toBe(true)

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
    const stale: ScanIndexSnapshot = { ...saved, format: 12, pricesVersion: '2026-01-01' }
    const upgraded = ScanIndex.fromSnapshot(stale)
    files.remove(codexRootFile)

    const result = await update(upgraded, files, host())
    expect(result.removedRunIds).toContain(CODEX_RUN)
    expect(upgraded.entry(CODEX_RUN)).toBeNull()
    expect(upgraded.snapshot().entries.map((entry) => entry.runId)).not.toContain(CODEX_RUN)
  })

  it('reprices every runner without rereads when only the table version changes', async () => {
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
      expect(now.kind).toBe(was?.kind)
      expect(now.priceTableVersion).toBe(PRICES_VERSION)
      if (now.kind === 'priced' && was?.kind === 'priced') expect(now.dollars).toBeCloseTo(was.dollars, 9)
    }
    await update(second, files, host())
    const reread = readSince(files, mark)
    expect(reread).toEqual([])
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
      format: 12,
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
    expect(SCAN_INDEX_FORMAT).toBe(14)

    const loaded = ScanIndex.fromSnapshot(saved)
    expect(loaded.entries()).toEqual(index.entries())
    const mark = files.reads.length
    await update(loaded, files, host())
    expect(readSince(files, mark)).toEqual([])
    expect(loaded.entries()).toEqual(index.entries())
  })

  const address = 'https://github.com/acme/tools/pull/7'
  it.each([
    [10, `gh pr merge ${address}</dev/null`],
    [11, `echo $((1<<2))\ngh pr merge ${address}`],
  ])('a rescan of a format-%i snapshot finds the merge that format missed', async (format, command) => {
    const line = (type: string, second: number, content: object): string =>
      `${JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        cwd: REPO,
        sessionId: '00000000-0000-4000-8000-000000000901',
        version: '2.9.0',
        uuid: `00000000-0000-4000-8000-00000000091${String(second)}`,
        timestamp: `2026-11-20T10:00:0${String(second)}.000Z`,
        type,
        message: { role: type, content: [content] },
      })}\n`
    const files = memoryFileAccess(T0)
    files.put(
      absPath(`${CLAUDE_ROOT}/${SLUG}/00000000-0000-4000-8000-000000000901.jsonl`),
      line('assistant', 1, { type: 'tool_use', id: 'toolu_901', name: 'Bash', input: { command } }) +
        line('user', 2, { type: 'tool_result', tool_use_id: 'toolu_901', content: '' }),
    )
    const id = runId('claude_code:00000000-0000-4000-8000-000000000901')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const saved = roundTrip(index.snapshot())
    expect(saved.entries.map((e) => e.runId)).toEqual([id])
    // As that format saved it: it misread the command, so there is no mark.
    const old = {
      ...saved,
      format,
      entries: saved.entries.map((e) => ({ ...e, delivery: { ...e.delivery, marks: [] } })),
    }

    const loaded = ScanIndex.fromSnapshot(scanIndexSnapshotOf(JSON.parse(JSON.stringify(old))))
    await update(loaded, files, host(), { mode: 'incremental' })
    expect(loaded.entry(id)?.delivery?.marks).toMatchObject([{ kind: 'merged', pullRequest: address, confirmed: true }])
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

describe('ScanIndex: opening logs ahead', () => {
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 200; i += 1) await Promise.resolve()
  }
  /** `files`, where a read of a path `holds` names waits for `open`. Lists the logs read so far. */
  const heldReads = (files: FileAccess, holds: (path: AbsPath) => boolean) => {
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (open = resolve))
    const read: AbsPath[] = []
    const held: FileAccess = {
      stat: (path) => files.stat(path),
      list: (path) => files.list(path),
      async readRange(path, offset, length) {
        read.push(path)
        if (holds(path)) await gate
        return files.readRange(path, offset, length)
      },
    }
    return { files: held, read, open }
  }

  it('opens the next source\'s logs while a log of the first is still being read', async () => {
    const base = tree()
    // Its head comes from the first read; assembly reads the rest, and waits there.
    const long = new TextDecoder().decode(await base.readRange(claudeRootFile, 0, 1_000_000)) + `${' '.repeat(1023)}\n`.repeat(200)
    base.put(claudeRootFile, long, later(1))
    let reads = 0
    const { files, read, open } = heldReads(base, (path) => path === claudeRootFile && (reads += 1) > 1)
    const index = ScanIndex.fromSnapshot(null)
    const scanning = update(index, files, host())
    for (let i = 0; i < 20; i += 1) await settle()
    expect(reads).toBeGreaterThan(1)
    expect(index.entry(runId('claude_code:00000000-0000-4000-8000-000000000101'))).toBeNull()
    expect(read).toContain(codexRootFile)
    // The next source is only read, not filed, until its turn.
    expect(index.entry(CODEX_RUN)).toBeNull()
    open()
    await scanning
    expect(index.entries()).toHaveLength(4)
  })

  it('goes on opening logs past a slow one, and counts each as it is read', async () => {
    const base = tree()
    addClaudeRuns(base, 60)
    const counts: number[] = []
    let total = 0
    const { files, open } = heldReads(base, (path) => path === claudeRootFile)
    let tick = 0
    const index = ScanIndex.fromSnapshot(null)
    const scanning = index.update(files, host(), SOURCES.slice(0, 1), {
      now: T0,
      mode: 'full',
      clock: () => (tick += 1000),
      onProgress: (p) => {
        counts.push(p.filesDone)
        total = p.filesTotal ?? 0
      },
    })
    for (let i = 0; i < 20; i += 1) await settle()
    expect(total).toBeGreaterThan(60)
    expect(counts.at(-1)).toBe(total - 1)
    expect(index.entries()).toHaveLength(0)
    open()
    await scanning
    expect(counts.at(-1)).toBe(total)
    expect(counts).toEqual([...counts].sort((a, b) => a - b))
  })

  it('opens and assembles the newest logs first', async () => {
    const files = memoryFileAccess(T0)
    for (const suffix of ['901', '905', '903']) putClaudeRun(files, REPO, suffix)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const opened = [...new Set(files.reads.map((r) => r.path.slice(-9, -6)))]
    expect(opened).toEqual(['905', '903', '901'])
    expect(index.entries().map((e) => e.runId.slice(-3))).toEqual(['905', '903', '901'])
  })

  it('asks for each log\'s size and time once', async () => {
    const base = tree()
    const statted: AbsPath[] = []
    const files: FileAccess = {
      stat: (path) => {
        if (path.endsWith('.jsonl') && !path.endsWith('history.jsonl')) statted.push(path)
        return base.stat(path)
      },
      list: (path) => base.list(path),
      readRange: (path, offset, length) => base.readRange(path, offset, length),
    }
    await update(ScanIndex.fromSnapshot(null), files, host())
    expect(statted.length).toBeGreaterThan(4)
    expect(new Set(statted).size).toBe(statted.length)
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
      format: 12,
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

  const PENDING = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'pricing rescan pending to recover per-call usage' }
  const codexWaiting = (snapshot: ScanIndexSnapshot): number => snapshot.waiting.filter((w) => w.runId === CODEX_RUN).length

  it.each(['an empty index', 'an entry already pending'] as const)('adopts an older Codex index over %s as pending, and the next update rereads it', async (over) => {
    const { files, stale } = await olderReader()
    const app = ScanIndex.fromSnapshot(over === 'an empty index' ? null : stale)
    const adopted = app.adoptSources(roundTrip(stale), SOURCES.map((s) => s.id))
    expect(adopted.changedRunIds.includes(CODEX_RUN)).toBe(over === 'an empty index')

    // The old snapshot keeps its rows visible until their files can be reread.
    expect(app.entry(CODEX_RUN)?.costEstimate).toEqual(PENDING)
    expect(app.entries()).toEqual(ScanIndex.fromSnapshot(stale).entries())
    expect(app.entry(CLAUDE_MAIN)?.costEstimate).toEqual(PENDING)
    const saved = roundTrip(app.snapshot())
    expect(saved.entries.find((e) => e.runId === CODEX_RUN)?.costEstimate).toEqual(PENDING)
    expect(codexWaiting(saved)).toBe(3)

    const fresh = await freshEntry(files, CODEX_RUN)
    for (const index of [app, ScanIndex.fromSnapshot(saved)]) {
      const mark = files.reads.length
      await update(index, files, host())
      const reread = readSince(files, mark)
      expect(reread).toContain(codexRootFile)
      expect(reread).toContain(claudeRootFile)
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
  const newProjectRun = (
    files: MemoryFileAccess,
    cwd: string,
    session = '00000000-0000-4000-8000-0000000009f1',
    at = '2026-11-21T09:00:00.000Z',
    root = CLAUDE_ROOT,
  ): void => {
    const line = claudeLine(session, '00000000-0000-4000-8000-0000000009f2', at).replace(
      JSON.stringify(REPO),
      JSON.stringify(cwd),
    )
    files.put(absPath(`${root}/${cwd.replaceAll('/', '-')}/${session}.jsonl`), line, later(5000))
  }

  const newCodexProjectRun = async (files: MemoryFileAccess, cwd: string, session: string): Promise<void> => {
    const original = new TextDecoder().decode(await files.readRange(codexRootFile, 0, 100_000))
    const line = original
      .replaceAll('00000000-0000-4000-8000-0000000000d1', session)
      .replaceAll(JSON.stringify(REPO), JSON.stringify(cwd))
    files.put(absPath(`${codexDir}/rollout-2026-11-20T10-00-00-${session}.jsonl`), line, later(8000))
  }

  /** `files` whose first read waits for `open`; `paused` settles when that read is reached. */
  const gated = (files: MemoryFileAccess): { files: FileAccess; paused: Promise<void>; open: () => void } => {
    let open: () => void = () => undefined
    let reached: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (open = resolve))
    const paused = new Promise<void>((resolve) => (reached = resolve))
    return {
      paused,
      open,
      files: {
        stat: files.stat.bind(files),
        list: files.list.bind(files),
        readRange: async (path, offset, length) => {
          reached()
          await gate
          return files.readRange(path, offset, length)
        },
      },
    }
  }

  const slotOf = (index: ScanIndex, id: string): { x: number; y: number } | undefined => {
    const row = index.snapshot().layout?.find((r) => r.projectId === id)
    return row === undefined ? undefined : { x: row.x, y: row.y }
  }
  /** World units between two projects' hulls; negative when they overlap. */
  const gapOf = (index: ScanIndex, a: string, b: string): number => {
    const [p, q] = [a, b].map((id) => index.projects().find((x) => x.id === id))
    if (p === undefined || q === undefined) throw new Error(`no project ${a} or ${b}`)
    return Math.hypot(p.galaxyCenter.x - q.galaxyCenter.x, p.galaxyCenter.y - q.galaxyCenter.y) - p.galaxyRadius - q.galaxyRadius
  }

  const ORIGIN = { x: 0, y: 0 }
  const ANCHOR = '/home/dev/projects/layout-anchor'
  const ANCHOR_SESSION = '00000000-0000-4000-8000-0000000000a1'
  const anchorFile = absPath(`${CLAUDE_ROOT}/-home-dev-projects-layout-anchor/${ANCHOR_SESSION}.jsonl`)
  /** The earliest project, so it takes the origin and every other project sits off it. */
  const anchorRun = (files: MemoryFileAccess): void => {
    newProjectRun(files, ANCHOR, ANCHOR_SESSION, '2026-11-19T09:00:00.000Z')
  }
  /** `count` more local runs of `cwd`. */
  const busyRuns = (files: MemoryFileAccess, cwd: string, count: number): void => {
    for (let i = 0; i < count; i += 1) {
      newProjectRun(files, cwd, `00000000-0000-4000-8000-${(0x1000 + i).toString(16).padStart(12, '0')}`)
    }
  }
  const only = (id: string): readonly Source[] => SOURCES.filter((s) => s.id === sourceId(id))
  const CLAUDE = only('claude-local')
  const CODEX = only('codex-local')
  const ids = (sources: readonly Source[]): SourceId[] => sources.map((s) => s.id)
  /** A full update of `sources` stopped at its first body read. */
  const cancelFull = async (index: ScanIndex, files: FileAccess, sources: readonly Source[]): Promise<void> => {
    const stop = new AbortController()
    const stopping: FileAccess = {
      stat: files.stat.bind(files),
      list: files.list.bind(files),
      readRange: (path, offset, length) => {
        stop.abort()
        return files.readRange(path, offset, length)
      },
    }
    await expect(index.update(stopping, host(), sources, { now: T0, mode: 'full', verifyCopyContents: false, signal: stop.signal })).rejects.toThrow()
  }

  function shuffledProjects(count: number): MemoryFileAccess {
    const files = memoryFileAccess(T0)
    const order = Array.from({ length: count }, (_, i) => i)
    let seed = 12345
    for (let i = order.length - 1; i > 0; i -= 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const j = Math.floor((seed / 2 ** 32) * (i + 1))
      const pick = order.splice(j, 1)
      order.splice(i, 0, ...pick)
    }
    for (const i of order) {
      const session = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`
      newProjectRun(files, `/home/dev/projects/fixture-${String(i)}`, session, new Date(T0 + i * 1000).toISOString())
    }
    return files
  }

  it.each([1, 2, 50, 400])('places %i shuffled projects while the first scan runs', async (count) => {
    const index = ScanIndex.fromSnapshot(null)
    const frames: ReturnType<ScanIndex['projects']>[] = []
    let tick = 0
    let firstSlots = 0
    await index.update(shuffledProjects(count), host(), CLAUDE, {
      now: T0, mode: 'full', verifyCopyContents: false,
      clock: () => (tick += 1000),
      onProgress: ({ runsIndexed }) => {
        if (runsIndexed <= (frames.at(-1)?.length ?? 0)) return
        frames.push(index.projects())
        if (frames.length === 1) firstSlots = index.snapshot().layout?.length ?? 0
      },
    })

    const final = centers(index)
    expect(frames.at(-1)).toHaveLength(count)
    if (count === 1) {
      expect(firstSlots).toBe(1)
      expect(frames[0]?.[0]?.galaxyCenter).toEqual(ORIGIN)
    } else {
      if (count > 2) expect(frames[0]?.length).toBeLessThan(count)
      for (const frame of frames) {
        const slots = frame.map(({ galaxyCenter }) => JSON.stringify(galaxyCenter))
        expect(new Set(slots).size).toBe(frame.length)
      }
    }
    for (const frame of frames) {
      for (const { id, galaxyCenter } of frame) expect(galaxyCenter).toEqual(final[id])
    }
    const projects = index.projects()
    for (const [i, a] of projects.entries()) {
      for (const b of projects.slice(i + 1)) {
        if (Math.hypot(a.galaxyCenter.x - b.galaxyCenter.x, a.galaxyCenter.y - b.galaxyCenter.y) <= a.galaxyRadius + b.galaxyRadius) {
          throw new Error(`${a.name} and ${b.name} overlap`)
        }
      }
    }
  })

  it('keeps growing hulls apart at the centers shown during the first scan', async () => {
    const count = 400
    const files = shuffledProjects(count)
    const growing = '/home/dev/projects/fixture-0'
    const late = source('late', 'claude_code', absPath('/home/dev/late'))
    for (let i = 0; i < 100; i += 1) {
      const session = `00000000-0000-4000-8000-${(0x1000 + i).toString(16).padStart(12, '0')}`
      newProjectRun(files, growing, session, '2026-11-22T09:00:00.000Z', late.rootPath)
    }
    const index = ScanIndex.fromSnapshot(null)
    const frames: ReturnType<ScanIndex['projects']>[] = []
    await index.update(files, host(), [...CLAUDE, late], {
      now: T0, mode: 'full', verifyCopyContents: false, clock: () => performance.now(),
      onProgress: ({ sourceId, runsIndexed }) => {
        if (sourceId === late.id || runsIndexed === count || (frames.length === 0 && runsIndexed > 0)) frames.push(index.projects())
      },
    })

    expect(frames.some((frame) => frame.length === count && frame.every((project) => project.galaxyRadius === 9.5))).toBe(true)
    expect(index.entries()).toHaveLength(count + 100)
    const final = centers(index)
    expect(Object.keys(final)).toHaveLength(count)
    for (const frame of [...frames, index.projects()]) {
      for (const [i, a] of frame.entries()) {
        expect(a.galaxyCenter).toEqual(final[a.id])
        for (const b of frame.slice(i + 1)) {
          const distance = Math.hypot(a.galaxyCenter.x - b.galaxyCenter.x, a.galaxyCenter.y - b.galaxyCenter.y)
          if (distance <= 1.08 * (a.galaxyRadius + b.galaxyRadius)) throw new Error(`${a.name} and ${b.name} overlap`)
        }
      }
    }
  })

  it('keeps the centers shown before a stop when the first scan starts again', async () => {
    const files = shuffledProjects(50)
    const index = ScanIndex.fromSnapshot(null)
    const stop = new AbortController()
    let shown: ReturnType<typeof centers> = {}
    let tick = 0
    await expect(index.update(files, host(), CLAUDE, {
      now: T0, mode: 'full', verifyCopyContents: false, signal: stop.signal,
      clock: () => (tick += 1000),
      onProgress: ({ runsIndexed }) => {
        if (runsIndexed < 2 || stop.signal.aborted) return
        shown = centers(index)
        stop.abort()
      },
    })).rejects.toThrow()
    expect(Object.keys(shown).length).toBeGreaterThanOrEqual(2)
    expect(Object.keys(shown).length).toBeLessThan(50)
    expect(centers(index)).toMatchObject(shown)

    const restarted = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    await restarted.update(files, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(restarted.projects()).toHaveLength(50)
    expect(centers(restarted)).toMatchObject(shown)
  })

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

  it('keeps saved centers when a cancelled full rescan is round-tripped and completed', async () => {
    const files = tree()
    anchorRun(files)
    newProjectRun(files, '/home/dev/projects/billing-api')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const { [ANCHOR]: anchor, ...retained } = centers(index)
    expect(anchor).toEqual(ORIGIN)
    expect(Object.keys(retained)).toHaveLength(2)

    // With the origin's project gone, placing the others again would move one of them there.
    files.remove(anchorFile)
    await cancelFull(index, files, SOURCES)
    expect(index.entries()).toEqual([])

    const reloaded = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    for (const [id, center] of Object.entries(retained)) expect(slotOf(reloaded, id)).toEqual(center)
    await update(reloaded, files, host())
    expect(centers(reloaded)).toEqual(retained)
    expect(slotOf(reloaded, ANCHOR)).toBeUndefined()
    expect(reloaded.snapshot().unfinished).toBeUndefined()
  })

  it.each(['in memory', 'after a reload'])('a cancelled full rescan holds slots and hulls until its own sources finish, %s', async (how) => {
    const files = tree()
    const busy = '/home/dev/projects/busy'
    anchorRun(files)
    busyRuns(files, busy, 100)
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const center = centers(first)[busy]
    files.remove(anchorFile)
    await cancelFull(first, files, CLAUDE)
    const index = how === 'in memory' ? first : ScanIndex.fromSnapshot(roundTrip(first.snapshot()))

    // Another source finishes first: that says nothing about the busy project, which has no run here now.
    await newCodexProjectRun(files, '/home/dev/projects/newcomer', '00000000-0000-4000-8000-0000000009f5')
    await index.update(files, host(), CODEX, { now: T0, mode: 'incremental', verifyCopyContents: false, round: 'all' })
    expect(slotOf(index, busy)).toEqual(center)
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)

    await index.update(files, host(), [...CLAUDE, ...only('agy-local')], { now: T0, mode: 'incremental', verifyCopyContents: false, round: 'all' })
    expect(centers(index)[busy]).toEqual(center)
    expect(gapOf(index, busy, '/home/dev/projects/newcomer')).toBeGreaterThan(0)
    expect(slotOf(index, ANCHOR)).toBeUndefined()
  })

  it('releases an old-format slot once its only source finishes, and a newcomer takes it', async () => {
    const files = memoryFileAccess(T0)
    anchorRun(files)
    const original = ScanIndex.fromSnapshot(null)
    await original.update(files, host(), CLAUDE, { now: T0, mode: 'full', verifyCopyContents: false })
    expect(centers(original)).toEqual({ [ANCHOR]: ORIGIN })
    files.remove(anchorFile)

    const index = ScanIndex.fromSnapshot({ ...roundTrip(original.snapshot()), format: 11 })
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)
    await index.update(files, host(), CLAUDE, { now: T0, mode: 'full', verifyCopyContents: false })
    expect(index.snapshot().layout).toEqual([])

    newProjectRun(files, '/home/dev/projects/newcomer')
    await index.update(files, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(centers(index)).toEqual({ '/home/dev/projects/newcomer': ORIGIN })
  })

  it('holds old-format slots, at their old hull size, until every source has finished', async () => {
    const files = tree()
    const busy = '/home/dev/projects/busy'
    anchorRun(files)
    busyRuns(files, busy, 100)
    const original = ScanIndex.fromSnapshot(null)
    await update(original, files, host())
    const center = centers(original)[busy]
    files.remove(anchorFile)
    await newCodexProjectRun(files, '/home/dev/projects/newcomer', '00000000-0000-4000-8000-0000000009f5')

    const index = ScanIndex.fromSnapshot({ ...roundTrip(original.snapshot()), format: 11 })
    await index.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'full', verifyCopyContents: false })
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)
    // The wait outlives the launch: this snapshot is of the current format.
    const relaunched = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    await relaunched.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'incremental', verifyCopyContents: false, round: 'all' })
    expect(slotOf(relaunched, ANCHOR)).toEqual(ORIGIN)

    await relaunched.update(files, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false, round: 'all' })
    expect(slotOf(relaunched, ANCHOR)).toBeUndefined()
    expect(centers(relaunched)[busy]).toEqual(center)
    expect(gapOf(relaunched, busy, '/home/dev/projects/newcomer')).toBeGreaterThan(0)
  })

  it.each(['an old format', 'a cancelled full rescan'])('a newcomer clears a busy hull still to be read again, after %s', async (cause) => {
    const files = tree()
    busyRuns(files, REPO, 100)
    const original = ScanIndex.fromSnapshot(null)
    await update(original, files, host())
    expect(centers(original)).toEqual({ [REPO]: ORIGIN })
    if (cause !== 'an old format') await cancelFull(original, files, CLAUDE)
    const saved = roundTrip(original.snapshot())
    const index = ScanIndex.fromSnapshot(cause === 'an old format' ? { ...saved, format: 11 } : saved)

    const newcomer = '/home/dev/projects/newcomer'
    await newCodexProjectRun(files, newcomer, '00000000-0000-4000-8000-0000000009f5')
    await index.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(slotOf(index, newcomer)).toBeDefined()
    await index.update(files, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(centers(index)[REPO]).toEqual(ORIGIN)
    expect(gapOf(index, REPO, newcomer)).toBeGreaterThan(0)
  })

  it('a snapshot with a slot but no run and no reason for it waits for the sources the caller names', async () => {
    const files = tree()
    anchorRun(files)
    const original = ScanIndex.fromSnapshot(null)
    await update(original, files, host())
    // An earlier build, stopped at the first read of a full rescan, saved the centers and nothing else.
    const bare: ScanIndexSnapshot = { ...roundTrip(original.snapshot()), files: [], entries: [], projects: [], waiting: [] }

    const index = ScanIndex.fromSnapshot(bare)
    index.expectSources(ids(SOURCES))
    await index.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'full', verifyCopyContents: false })
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)
    await index.update(files, host(), CLAUDE, { now: T0, mode: 'full', verifyCopyContents: false })
    expect(centers(index)).toEqual(centers(original))

    // A source no longer saved has nothing left to answer.
    const without = ScanIndex.fromSnapshot(bare)
    without.expectSources(ids(SOURCES.slice(1)))
    await without.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'full', verifyCopyContents: false })
    expect(slotOf(without, ANCHOR)).toBeUndefined()
  })

  it.each(['incremental', 'full'] as const)('keeps centers through a %s rescan that cannot list the source, then releases what is gone', async (mode) => {
    const files = tree()
    anchorRun(files)
    newProjectRun(files, '/home/dev/projects/billing-api')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const { [ANCHOR]: anchor, ...retained } = centers(index)
    expect(anchor).toEqual(ORIGIN)
    files.remove(anchorFile)
    const offline: FileAccess = {
      stat: files.stat.bind(files),
      readRange: files.readRange.bind(files),
      list: (dir) => (dir === CLAUDE_ROOT ? Promise.reject(FileAccessError.of('io', dir)) : files.list(dir)),
    }
    await index.update(offline, host(), SOURCES, { now: T0, mode, verifyCopyContents: false })
    expect(index.entries().some((e) => e.sourceId === sourceId('claude-local'))).toBe(false)

    await update(index, files, host())
    expect(centers(index)).toEqual(retained)
    expect(slotOf(index, ANCHOR)).toBeUndefined()
  })

  it('keeps centers when the other reader was cancelled, or its file may be old, until it finishes', async () => {
    const files = tree()
    const kept = '/home/dev/projects/wsl-kept'
    anchorRun(files)
    await newCodexProjectRun(files, kept, '00000000-0000-4000-8000-0000000009f8')
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    const center = centers(app)[kept]
    files.remove(anchorFile)

    const wsl = ScanIndex.fromSnapshot(null)
    const empty = wsl.snapshot()
    await cancelFull(wsl, files, CODEX)
    app.adoptSources(roundTrip(wsl.snapshot()), ids(CODEX))
    expect(centers(app)[kept]).toBeUndefined()
    await app.update(files, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(slotOf(app, kept)).toEqual(center)

    app.adoptSources(empty, ids(CODEX), { current: false })
    expect(slotOf(app, kept)).toEqual(center)

    await wsl.update(files, host(), CODEX, { now: T0, mode: 'incremental', verifyCopyContents: false })
    await app.update(files, host(), SOURCES.filter((s) => s.runner !== 'codex'), { now: T0, mode: 'incremental', verifyCopyContents: false, round: 'all' })
    app.adoptSources(wsl.snapshot(), ids(CODEX), { round: 'all' })
    expect(centers(app)[kept]).toEqual(center)
    expect(slotOf(app, ANCHOR)).toBeUndefined()
  })

  it('keeps an unchanged WSL center when a local launch scan finishes before WSL adoption', async () => {
    const files = tree()
    const wslProject = '/home/dev/projects/wsl-kept'
    await newCodexProjectRun(files, wslProject, '00000000-0000-4000-8000-0000000009f8')
    newProjectRun(files, '/home/dev/projects/local-kept', '00000000-0000-4000-8000-0000000009f9')
    const original = ScanIndex.fromSnapshot(null)
    await update(original, files, host())
    const savedCenter = centers(original)[wslProject]
    if (savedCenter === undefined || (savedCenter.x === 0 && savedCenter.y === 0)) {
      throw new Error('the WSL fixture project needs a non-origin center')
    }

    const oldSnapshot: ScanIndexSnapshot = { ...roundTrip(original.snapshot()), format: SCAN_INDEX_FORMAT + 1 }
    const launched = ScanIndex.fromSnapshot(oldSnapshot)
    const wsl = ScanIndex.fromSnapshot(null)
    const codex = SOURCES.filter((item) => item.id === sourceId('codex-local'))
    const claude = SOURCES.filter((item) => item.id === sourceId('claude-local'))
    await wsl.update(files, host(), codex, { now: T0, mode: 'full', verifyCopyContents: false })

    await launched.update(files, host(), claude, { now: later(10_000), mode: 'full', verifyCopyContents: false })
    launched.adoptSources(wsl.snapshot(), codex.map((item) => item.id))
    expect(centers(launched)[wslProject]).toEqual(savedCenter)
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

  it('keeps the shared center and reuses a released slot when WSL removes its run during a gated full rescan', async () => {
    const files = tree()
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    const before = centers(app)
    const sharedCenter = before[REPO]
    if (sharedCenter === undefined) throw new Error('the shared fixture project has no center')

    const removedId = '00000000-0000-4000-8000-0000000009f7'
    newProjectRun(files, '/home/dev/projects/released-slot', removedId)
    await update(app, files, host())
    const releasedCenter = centers(app)['/home/dev/projects/released-slot']
    if (releasedCenter === undefined) throw new Error('the removable fixture project has no center')
    files.remove(absPath(`${CLAUDE_ROOT}/-home-dev-projects-released-slot/${removedId}.jsonl`))
    await update(app, files, host())

    files.remove(claudeRootFile)
    newProjectRun(files, REPO, '00000000-0000-4000-8000-0000000009f6')
    await newCodexProjectRun(files, '/home/dev/projects/wsl-new-project', '00000000-0000-4000-8000-0000000009f5')
    const wsl = ScanIndex.fromSnapshot(null)
    await wsl.update(files, host(), SOURCES.slice(1), { now: later(9_000), mode: 'incremental', verifyCopyContents: false })
    const snapshot = wsl.snapshot()
    const sharedRuns = snapshot.entries.filter((entry) => entry.projectId === REPO)
    expect(sharedRuns.length).toBeGreaterThan(0)
    const sharedFiles = new Set(sharedRuns.flatMap((entry) => entry.fileFingerprints.map((fp) => fp.path)))
    const adopted = {
      ...snapshot,
      entries: snapshot.entries.filter((entry) => entry.projectId !== REPO),
      files: snapshot.files.filter((file) => !sharedFiles.has(file.path)),
    }

    const { files: slowFiles, paused, open } = gated(files)
    const claudeSource = SOURCES.find((s) => s.id === sourceId('claude-local'))
    if (claudeSource === undefined) throw new Error('the local Claude fixture source is missing')
    const rescanning = app.update(slowFiles, host(), [claudeSource], { now: later(10_000), mode: 'full', verifyCopyContents: false })
    await paused
    app.adoptSources(adopted, SOURCES.slice(1).map((s) => s.id))
    open()
    await rescanning

    const after = centers(app)
    expect(after[REPO]).toEqual(sharedCenter)
    const newcomer = after['/home/dev/projects/wsl-new-project']
    if (newcomer === undefined) throw new Error('the WSL newcomer has no center')
    expect(newcomer).toEqual(releasedCenter)
    const radii = new Map(app.projects().map((p) => [p.id, p.galaxyRadius]))
    const gap = Math.hypot(newcomer.x - sharedCenter.x, newcomer.y - sharedCenter.y)
      - (radii.get(REPO as never) ?? 0)
      - (radii.get('/home/dev/projects/wsl-new-project' as never) ?? 0)
    expect(gap).toBeGreaterThan(0)
  })

  it('keeps local centers and clear newcomers when WSL adoption overlaps a gated incremental rescan', async () => {
    const files = tree()
    newProjectRun(files, '/home/dev/projects/billing-api')
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    const before = centers(app)
    const localCenter = before['/home/dev/projects/billing-api']
    if (localCenter === undefined || (localCenter.x === 0 && localCenter.y === 0)) {
      throw new Error('the local fixture project needs a non-origin center')
    }

    const codexBytes = await files.readRange(codexRootFile, 0, 100_000)
    const codexText = new TextDecoder().decode(codexBytes)
    files.put(
      codexRootFile,
      codexText.replaceAll(JSON.stringify(REPO), JSON.stringify('/home/dev/projects/wsl-project')),
      later(8_000),
    )
    const wsl = ScanIndex.fromSnapshot(null)
    await wsl.update(files, host(), SOURCES.filter((s) => s.id !== sourceId('claude-local')), {
      now: T0,
      mode: 'incremental',
    })

    files.remove(
      absPath(`${CLAUDE_ROOT}/-home-dev-projects-billing-api/00000000-0000-4000-8000-0000000009f1.jsonl`),
    )
    newProjectRun(files, '/home/dev/projects/billing-api', '00000000-0000-4000-8000-0000000009f3')
    newProjectRun(files, '/home/dev/projects/new-project', '00000000-0000-4000-8000-0000000009f4')

    const { files: slowFiles, paused, open } = gated(files)
    const claudeSource = SOURCES.find((s) => s.id === sourceId('claude-local'))
    if (claudeSource === undefined) throw new Error('the local Claude fixture source is missing')
    const rescanning = app.update(slowFiles, host(), [claudeSource], { now: later(10_000), mode: 'incremental', verifyCopyContents: false })
    await paused
    const adopted = app.adoptSources(wsl.snapshot(), SOURCES.slice(1).map((s) => s.id))
    expect(adopted.removedRunIds).toEqual([])
    open()
    await rescanning

    const after = centers(app)
    expect(after['/home/dev/projects/billing-api']).toEqual(localCenter)
    const newcomers = Object.keys(after).filter((id) => !(id in before))
    expect(newcomers.sort()).toEqual(['/home/dev/projects/new-project', '/home/dev/projects/wsl-project'])
    const radii = new Map(app.projects().map((p) => [p.id, p.galaxyRadius]))
    for (const newcomer of newcomers) {
      const fresh = after[newcomer]
      if (fresh === undefined) throw new Error(`the newcomer ${newcomer} has no center`)
      for (const [id, center] of Object.entries(after)) {
        if (id === newcomer) continue
        const gap = Math.hypot(fresh.x - center.x, fresh.y - center.y) - (radii.get(id as never) ?? 0) - (radii.get(newcomer as never) ?? 0)
        expect(gap).toBeGreaterThan(0)
      }
    }
  })

  it('keeps a busy hull clear when its WSL run survives a gated full rescan', async () => {
    const files = tree()
    busyRuns(files, REPO, 100)
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    const localRuns = (): number => app.entries().filter((e) => e.projectId === REPO && e.sourceId === sourceId('claude-local')).length
    expect(localRuns()).toBe(102)
    const center = centers(app)[REPO]
    const newcomer = '/home/dev/projects/wsl-new-project'
    await newCodexProjectRun(files, newcomer, '00000000-0000-4000-8000-0000000009f5')
    const wsl = ScanIndex.fromSnapshot(null)
    await wsl.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'incremental', verifyCopyContents: false })

    const { files: slowFiles, paused, open } = gated(files)
    const rescanning = app.update(slowFiles, host(), CLAUDE, { now: T0, mode: 'full', verifyCopyContents: false })
    await paused
    expect(localRuns()).toBe(0)
    expect(app.entry(CODEX_RUN)).not.toBeNull()
    app.adoptSources(wsl.snapshot(), ids(SOURCES.slice(1)))
    open()
    await rescanning

    expect(localRuns()).toBe(102)
    expect(centers(app)[REPO]).toEqual(center)
    expect(gapOf(app, REPO, newcomer)).toBeGreaterThan(0)
  })

  it('keeps a shared center when WSL removes its run during a gated incremental replacement', async () => {
    const files = tree()
    const shared = '/home/dev/projects/wsl-shared'
    const oldSession = '00000000-0000-4000-8000-0000000000a2'
    const newSession = '00000000-0000-4000-8000-0000000009f3'
    anchorRun(files)
    newProjectRun(files, shared, oldSession)
    const codexText = new TextDecoder().decode(await files.readRange(codexRootFile, 0, 100_000))
    files.put(codexRootFile, codexText.replaceAll(JSON.stringify(REPO), JSON.stringify(shared)), later(8_000))
    const app = ScanIndex.fromSnapshot(null)
    await update(app, files, host())
    const center = centers(app)[shared]
    if (center === undefined) throw new Error('the shared fixture project has no center')
    expect(center).not.toEqual(ORIGIN)
    // Free the origin, so a lost center could not come back to the same place.
    files.remove(anchorFile)
    await update(app, files, host())
    expect(slotOf(app, ANCHOR)).toBeUndefined()

    files.remove(absPath(`${CLAUDE_ROOT}/-home-dev-projects-wsl-shared/${oldSession}.jsonl`))
    newProjectRun(files, shared, newSession)
    const wslFiles = tree()
    wslFiles.remove(codexRootFile)
    const wsl = ScanIndex.fromSnapshot(null)
    await wsl.update(wslFiles, host(), SOURCES.slice(1), { now: T0, mode: 'incremental', verifyCopyContents: false })

    const { files: slowFiles, paused, open } = gated(files)
    const rescanning = app.update(slowFiles, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false })
    await paused
    expect(app.entry(runId(`claude_code:${oldSession}`))).toBeNull()
    expect(app.entry(CODEX_RUN)).not.toBeNull()
    expect(app.adoptSources(wsl.snapshot(), ids(SOURCES.slice(1))).removedRunIds).toContain(CODEX_RUN)
    expect(app.entries().some((e) => e.projectId === shared)).toBe(false)
    expect(slotOf(app, shared)).toEqual(center)
    open()
    await rescanning

    expect(app.entry(runId(`claude_code:${newSession}`))).not.toBeNull()
    expect(centers(app)[shared]).toEqual(center)
  })

  /** `files` with some calls answered by a failure instead. */
  const failing = (files: FileAccess, over: { [K in keyof FileAccess]?: (path: AbsPath) => FileAccessError | null }): FileAccess => ({
    stat: (path) => {
      const error = over.stat?.(path) ?? null
      return error === null ? files.stat(path) : Promise.reject(error)
    },
    list: (dir) => {
      const error = over.list?.(dir) ?? null
      return error === null ? files.list(dir) : Promise.reject(error)
    },
    readRange: (path, offset, length) => {
      const error = over.readRange?.(path) ?? null
      return error === null ? files.readRange(path, offset, length) : Promise.reject(error)
    },
  })
  const io = (path: AbsPath): FileAccessError => FileAccessError.of('io', path)

  /**
   * One failed scan of a project that still exists. The project sits off the origin, whose own
   * project is gone, so freeing its slot and placing it again would move it there.
   */
  interface Fault {
    readonly name: string
    readonly project: string
    /** Puts the project's one log in place. */
    readonly put: (files: MemoryFileAccess) => void | Promise<void>
    readonly files?: (files: MemoryFileAccess) => FileAccess
    readonly host?: () => ScanHost
    /** The scan stops with an error. */
    readonly throws?: boolean
  }
  const LIVE = '/home/dev/projects/billing-api'
  const liveFile = absPath(`${CLAUDE_ROOT}/-home-dev-projects-billing-api/00000000-0000-4000-8000-0000000009f1.jsonl`)
  const putLive = (files: MemoryFileAccess): void => {
    newProjectRun(files, LIVE)
  }
  /** `putLive` with a log over one head chunk, so its body is read apart from its head. */
  const putLongLive = async (files: MemoryFileAccess): Promise<void> => {
    putLive(files)
    const line = new TextDecoder().decode(await files.readRange(liveFile, 0, 100_000))
    files.put(liveFile, `${line}${'\n'.repeat(70_000)}`, later(5000))
  }
  it.each(
    (['claude_code', 'codex', 'mixed'] as const).flatMap((runner) =>
      (['incremental', 'full'] as const).map((mode) => ({ runner, mode })),
    ),
  )('holds slots after a failed $runner root listing during a scan in $mode mode even if the root returns', async ({ runner, mode }) => {
    const files = tree()
    const root = runner === 'codex' ? CODEX_ROOT : CLAUDE_ROOT
    const affected = source('affected', runner, root)
    const sources = runner === 'codex' ? [...CLAUDE, affected] : [affected]
    anchorRun(files)
    if (runner === 'codex') await newCodexProjectRun(files, LIVE, '00000000-0000-4000-8000-0000000009f1')
    else putLive(files)
    const index = ScanIndex.fromSnapshot(null)
    await index.update(files, host(), sources, { now: T0, mode: 'incremental', verifyCopyContents: false })
    const center = slotOf(index, LIVE)
    expect(center).toBeDefined()
    expect(center).not.toEqual(ORIGIN)
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)
    files.remove(anchorFile)

    // The listing saw a missing root. Later calls see the restored directory.
    const interrupted = failing(files, { list: (path) => (path === root ? FileAccessError.notFound(path) : null) })
    const result = await index.update(interrupted, host(), sources, { now: T0, mode, verifyCopyContents: false })
    expect(result.problems).toContainEqual({
      sourceId: affected.id,
      path: root,
      problem: { kind: 'unreadable', reason: 'not-found' },
    })
    expect(slotOf(index, LIVE)).toEqual(center)
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)

    const reloaded = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    await reloaded.update(files, host(), sources, { now: T0, mode, verifyCopyContents: false })
    expect(centers(reloaded)[LIVE]).toEqual(center)
    expect(slotOf(reloaded, ANCHOR)).toBeUndefined()
  })

  const AGY_PROJECT = '/home/dev/projects/agy-only'
  const agyHost = (): ScanHost => ({
    ...host(),
    agySummaries: () => Promise.resolve(AGY_ROWS.map((r) => ({ ...r, workspaceUris: [`file://${AGY_PROJECT}`] }))),
  })
  const WT_ONLY = '/home/dev/projects/tree-only'
  const treeHost = (): ScanHost => ({
    ...agyHost(),
    gitCommonDir: (cwd) => (cwd === `${WT_ONLY}-wt` ? Promise.resolve(absPath(`${WT_ONLY}/.git`)) : host().gitCommonDir(cwd)),
  })
  const FAULTS: readonly Fault[] = [
    {
      name: 'its header cannot be read',
      project: LIVE,
      put: putLive,
      files: (files) => failing(files, { readRange: (p) => (p === liveFile ? io(p) : null) }),
    },
    {
      name: 'its body cannot be read, though its header can',
      project: LIVE,
      put: putLongLive,
      files: (files) => {
        let reads = 0
        return failing(files, { readRange: (p) => (p === liveFile && (reads += 1) > 1 ? io(p) : null) })
      },
    },
    {
      name: 'its stat fails',
      project: LIVE,
      put: putLive,
      files: (files) => failing(files, { stat: (p) => (p === liveFile ? io(p) : null) }),
    },
    {
      name: 'its folder cannot be listed',
      project: LIVE,
      put: putLive,
      files: (files) => failing(files, { list: (p) => (liveFile.startsWith(`${p}/`) && p !== CLAUDE_ROOT ? io(p) : null) }),
    },
    {
      name: 'a link to its folder cannot be followed',
      project: LIVE,
      put: putLive,
      files: (files) => ({
        ...failing(files, {}),
        list: async (dir) =>
          (await files.list(dir)).map((e) =>
            dir === CLAUDE_ROOT && e.name.endsWith('billing-api') ? { name: e.name, isDirectory: false, unresolved: true as const } : e,
          ),
      }),
    },
    {
      name: 'its source’s root is missing',
      project: LIVE,
      put: putLive,
      files: (files) => ({
        ...failing(files, { list: (p) => (p.startsWith(CLAUDE_ROOT) ? FileAccessError.notFound(p) : null) }),
        stat: (p) => (p.startsWith(CLAUDE_ROOT) ? Promise.resolve(null) : files.stat(p)),
      }),
    },
    {
      name: 'its source’s root goes missing after it was listed',
      project: LIVE,
      put: putLive,
      files: (files) => ({
        ...failing(files, { list: (p) => (p.startsWith(`${CLAUDE_ROOT}/`) ? FileAccessError.notFound(p) : null) }),
        stat: (p) => (p.startsWith(CLAUDE_ROOT) ? Promise.resolve(null) : files.stat(p)),
      }),
    },
    {
      name: 'the scan fails outright after placing its file',
      project: LIVE,
      put: putLive,
      files: (files) => ({
        ...failing(files, {}),
        list: (p) => (p === CODEX_ROOT ? Promise.reject(new Error('the window is gone')) : files.list(p)),
        readRange: (p, offset, length) => files.readRange(p, offset, length),
      }),
      throws: true,
    },
    {
      name: 'the Antigravity rows cannot be read',
      project: AGY_PROJECT,
      put: () => undefined,
      host: () => ({ ...agyHost(), agySummaries: () => Promise.reject(new Error('the database is locked')) }),
    },
    {
      name: 'the Antigravity history cannot be read',
      project: '/home/dev/projects/agy-history',
      put: (files) => {
        const cid = '00000000-0000-4000-8000-0000000000e7'
        files.put(
          absPath(`${AGY_ROOT}/brain/${cid}/.system_generated/logs/transcript_full.jsonl`),
          readFileSync(join(FIXTURES, 'agy', 'brain', '00000000-0000-4000-8000-0000000000e1', '.system_generated', 'logs', 'transcript_full.jsonl')),
        )
        files.put(absPath(`${AGY_ROOT}/history.jsonl`), `${JSON.stringify({ conversationId: cid, workspace: '/home/dev/projects/agy-history' })}\n`)
      },
      files: (files) => failing(files, { readRange: (p) => (p.endsWith('history.jsonl') ? io(p) : null) }),
    },
    {
      name: 'git cannot be asked about its worktree',
      project: WT_ONLY,
      put: (files) => {
        newProjectRun(files, `${WT_ONLY}-wt`)
      },
      host: () => ({ ...treeHost(), gitCommonDir: () => Promise.reject(new Error('git timed out')) }),
    },
  ]

  it.each(
    FAULTS.flatMap((fault) =>
      (['a full rescan', 'an old-format load'] as const).flatMap((when) =>
        (['incremental', 'full'] as const).map((retry) => ({ fault, name: fault.name, when, retry })),
      ),
    ),
  )('keeps a live project’s center when $name in $when, through a reload and a later $retry rescan', async ({ fault, when, retry }) => {
    const files = tree()
    anchorRun(files)
    await fault.put(files)
    const original = ScanIndex.fromSnapshot(null)
    await update(original, files, treeHost())
    const before = centers(original)
    const center = before[fault.project]
    expect(before[ANCHOR]).toEqual(ORIGIN)
    expect(center).toBeDefined()
    files.remove(anchorFile)

    const saved = roundTrip(original.snapshot())
    const index = when === 'a full rescan' ? original : ScanIndex.fromSnapshot({ ...saved, format: 11 })
    const scan = index.update(fault.files?.(files) ?? files, fault.host?.() ?? treeHost(), SOURCES, { now: T0, mode: 'full', verifyCopyContents: false })
    if (fault.throws === true) await expect(scan).rejects.toThrow('the window is gone')
    else await scan
    expect(slotOf(index, fault.project)).toEqual(center)
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)

    // The next scan has nothing wrong with it: it finds the project, and only then is the origin free.
    const next = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    await update(next, files, treeHost(), { mode: retry })
    const { [ANCHOR]: gone, ...live } = before
    expect(gone).toEqual(ORIGIN)
    expect(centers(next)).toEqual(live)
    expect(slotOf(next, ANCHOR)).toBeUndefined()
    expect(next.snapshot().unfinished).toBeUndefined()
    const fresh = ScanIndex.fromSnapshot(null)
    await update(fresh, files, treeHost())
    const byRun = (i: ScanIndex): unknown => [...i.entries()].sort((a, b) => (a.runId < b.runId ? -1 : 1))
    expect(byRun(next)).toEqual(byRun(fresh))

    // Settled: nothing is read again, but for the Antigravity history, which every scan compares.
    const mark = files.reads.length
    await update(next, files, treeHost())
    expect(readSince(files, mark).filter((path) => !path.endsWith('history.jsonl'))).toEqual([])
  })

  it('a log deleted while the scan runs is gone, not unread: its slot is freed', async () => {
    const files = tree()
    anchorRun(files)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const racing: FileAccess = failing(files, { readRange: (p) => (p === anchorFile ? FileAccessError.notFound(p) : null) })
    await index.update(racing, host(), SOURCES, { now: T0, mode: 'full', verifyCopyContents: false })
    expect(slotOf(index, ANCHOR)).toBeUndefined()
    expect(index.snapshot().unfinished).toBeUndefined()
  })

  it('an incremental scan that cannot place a grown run keeps its project’s slot, and the next scan puts it back', async () => {
    const files = tree()
    anchorRun(files)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, agyHost())
    const center = centers(index)[AGY_PROJECT]
    expect(center).toBeDefined()
    files.remove(anchorFile)
    const transcript = absPath(`${AGY_ROOT}/brain/00000000-0000-4000-8000-0000000000e1/.system_generated/logs/transcript_full.jsonl`)
    files.append(transcript, '\n', later(9000))
    const result = await update(index, files, { ...agyHost(), agySummaries: () => Promise.reject(new Error('the database is locked')) })
    expect(result.problems).toContainEqual({
      sourceId: sourceId('agy-local'),
      path: absPath(`${AGY_ROOT}/conversation_summaries.db`),
      problem: { kind: 'unreadable', reason: 'io' },
    })
    expect(slotOf(index, AGY_PROJECT)).toEqual(center)

    await update(index, files, agyHost())
    expect(centers(index)[AGY_PROJECT]).toEqual(center)
    expect(index.entry(AGY_RUN)?.fileFingerprints).toHaveLength(2)
  })

  it('a run that grew while its Antigravity database was gone stays in its project', async () => {
    const files = tree()
    anchorRun(files)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, agyHost())
    const center = centers(index)[AGY_PROJECT]
    expect(center).toBeDefined()
    files.remove(anchorFile)
    files.append(absPath(`${AGY_ROOT}/brain/00000000-0000-4000-8000-0000000000e1/.system_generated/logs/transcript_full.jsonl`), '\n', later(9000))
    await update(index, files, { ...agyHost(), agySummaries: () => Promise.resolve([]) })
    expect(centers(index)[AGY_PROJECT]).toEqual(center)
    await update(index, files, agyHost())
    expect(centers(index)[AGY_PROJECT]).toEqual(center)
  })

  it('a folder git could not be asked about here is settled once the other reader’s index names its project', async () => {
    const files = tree()
    anchorRun(files)
    newProjectRun(files, `${WT_ONLY}-wt`)
    await newCodexProjectRun(files, `${WT_ONLY}-wt`, '00000000-0000-4000-8000-0000000009f5')
    const index = ScanIndex.fromSnapshot(null)
    const options = { now: T0, mode: 'incremental', verifyCopyContents: false } as const
    await index.update(files, { ...treeHost(), gitCommonDir: () => Promise.reject(new Error('git timed out')) }, CLAUDE, options)
    const wsl = ScanIndex.fromSnapshot(null)
    await wsl.update(files, treeHost(), CODEX, options)
    index.adoptSources(wsl.snapshot(), ids(CODEX))

    await index.update(files, treeHost(), CLAUDE, options)
    expect(index.projects().map((p) => String(p.id))).not.toContain(`${WT_ONLY}-wt`)
    const mark = files.reads.length
    await index.update(files, treeHost(), CLAUDE, { ...options, round: 'all' })
    index.adoptSources(wsl.snapshot(), ids(CODEX), { round: 'all' })
    expect(files.reads.length - mark).toBe(0)
    expect(index.snapshot().unfinished).toBeUndefined()
    expect(slotOf(index, `${WT_ONLY}-wt`)).toBeUndefined()
  })

  it('keeps a retained run only when the other reader did not file its log under another run', async () => {
    const files = tree()
    const wsl = ScanIndex.fromSnapshot(null)
    await update(wsl, files, host())
    const snapshot = roundTrip(wsl.snapshot())
    const index = ScanIndex.fromSnapshot(snapshot)
    const renamed = runId('claude_code:00000000-0000-4000-8000-0000000009f7')
    const theirs = snapshot.entries.flatMap((e) => (e.runId === CLAUDE_MAIN ? [{ ...e, runId: renamed }] : e.runId === CLAUDE_WT ? [] : [e]))
    index.adoptSources({ ...snapshot, entries: theirs }, ids(CLAUDE), { retain: () => true })
    expect(index.entry(renamed)).not.toBeNull()
    expect(index.entry(CLAUDE_MAIN)).toBeNull()
    expect(index.entry(CLAUDE_WT)).not.toBeNull()
  })

  it('a scan whose files may lack stored copies frees no slot', async () => {
    const files = tree()
    anchorRun(files)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    files.remove(anchorFile)
    await index.update(files, host(), SOURCES, { now: T0, mode: 'incremental', verifyCopyContents: false, partial: true })
    expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)
    await update(index, files, host())
    expect(slotOf(index, ANCHOR)).toBeUndefined()
  })

  it('a source folder that is gone, but for the stored copies of some of its logs, frees no slot', async () => {
    const files = tree()
    anchorRun(files)
    putLive(files)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const { [LIVE]: center } = centers(index)
    const gone: FileAccess = {
      stat: (p) => (p.startsWith(CLAUDE_ROOT) ? Promise.resolve(null) : files.stat(p)),
      list: (p) => (p.startsWith(CLAUDE_ROOT) ? Promise.reject(FileAccessError.notFound(p)) : files.list(p)),
      readRange: (p, offset, length) => (p.startsWith(CLAUDE_ROOT) ? Promise.reject(FileAccessError.notFound(p)) : files.readRange(p, offset, length)),
    }
    // Only the anchor was copied; the live project matched a never-copy pattern, say.
    const copied = { original: anchorFile } as StoredCopy
    const info = await files.stat(anchorFile)
    const copies: StoredCopies = {
      copyOf: (p) => (p === anchorFile ? copied : null),
      statCopyOf: (p) => (p === anchorFile ? info : null),
      entriesIn: (dir) => {
        if (!anchorFile.startsWith(`${dir}/`)) return null
        const [name = '', ...rest] = anchorFile.slice(dir.length + 1).split('/')
        return [{ name, isDirectory: rest.length > 0 }]
      },
      readCopy: (_, offset, length) => files.readRange(anchorFile, offset, length),
    }
    await index.update(withStoredCopies(gone, copies), host(), SOURCES, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(centers(index)[ANCHOR]).toEqual(ORIGIN)
    expect(centers(index)[LIVE]).toBeUndefined()
    expect(slotOf(index, LIVE)).toEqual(center)
  })

  it('a run held back for a folder in one source is let go by that source’s next scan, whichever source holds its entry', async () => {
    const files = tree()
    const second = source('claude-copy', 'claude_code', absPath('/srv/log-copy'))
    const at = (path: AbsPath): AbsPath => absPath(path.replace(CLAUDE_ROOT, second.rootPath))
    files.put(at(claudeRootFile), await files.readRange(claudeRootFile, 0, 1_000_000))
    files.put(at(claudeSubFile), await files.readRange(claudeSubFile, 0, 1_000_000))
    const index = ScanIndex.fromSnapshot(null)
    const options = { now: T0, mode: 'incremental', verifyCopyContents: false } as const
    await index.update(files, host(), [...CLAUDE, second], options)
    expect(index.entry(CLAUDE_MAIN)?.sourceId).toBe(sourceId('claude-local'))
    const folder = at(claudeSubFile).slice(0, at(claudeSubFile).lastIndexOf('/'))
    await index.update(failing(files, { list: (p) => (p === folder ? io(p) : null) }), host(), [second], options)
    expect(index.snapshot().files.some((f) => f.path === folder && f.hasUnreadCwd)).toBe(true)
    await index.update(files, host(), [second], options)
    expect(index.snapshot().files.some((f) => f.path === folder)).toBe(false)
  })

  it('after a launch, a grown run whose header cannot be read keeps its project until the next scan', async () => {
    const files = tree()
    anchorRun(files)
    putLive(files)
    const first = ScanIndex.fromSnapshot(null)
    await update(first, files, host())
    const center = centers(first)[LIVE]
    files.remove(anchorFile)
    files.append(liveFile, claudeLine('00000000-0000-4000-8000-0000000009f1', '00000000-0000-4000-8000-0000000009f6', '2026-11-21T09:01:00.000Z').replace(JSON.stringify(REPO), JSON.stringify(LIVE)), later(9000))
    const index = ScanIndex.fromSnapshot(roundTrip(first.snapshot()))
    // Only the first read fails: a second try in the same scan must not file the run with no project.
    let reads = 0
    await index.update(failing(files, { readRange: (p) => (p === liveFile && (reads += 1) === 1 ? io(p) : null) }), host(), SOURCES, { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(centers(index)[LIVE]).toEqual(center)

    await update(index, files, host())
    expect(centers(index)[LIVE]).toEqual(center)
    expect(index.entry(runId('claude_code:00000000-0000-4000-8000-0000000009f1'))?.turnCount).toBeDefined()
    expect(slotOf(index, ANCHOR)).toBeUndefined()
  })

  it('removing a source holds its slots when asked to, until the sources are named again', async () => {
    const files = tree()
    anchorRun(files)
    putLive(files)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    const before = centers(index)
    index.removeSource(sourceId('claude-local'), { keepSlots: true })
    await index.update(files, host(), SOURCES.slice(1), { now: T0, mode: 'incremental', verifyCopyContents: false })
    expect(slotOf(index, LIVE)).toEqual(before[LIVE])

    const next = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
    next.expectSources(ids(SOURCES))
    files.remove(anchorFile)
    await update(next, files, host())
    expect(centers(next)[LIVE]).toEqual(before[LIVE])
    expect(slotOf(next, ANCHOR)).toBeUndefined()
  })

  describe('a log that is in two places', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })
    const COPY_ROOT = absPath('/srv/log-copy')
    const COPY = source('claude-copy', 'claude_code', COPY_ROOT)
    const copyFile = absPath(liveFile.replace(CLAUDE_ROOT, COPY_ROOT))
    const LIVE_RUN = runId('claude_code:00000000-0000-4000-8000-0000000009f1')
    const [ORIGINAL] = CLAUDE as readonly [Source]
    const putCopy = async (files: MemoryFileAccess, to: AbsPath = copyFile): Promise<void> => {
      files.put(to, await files.readRange(liveFile, 0, 100_000), later(6000))
    }
    const scan = (index: ScanIndex, files: FileAccess, sources: readonly Source[], mode: 'incremental' | 'full' = 'incremental'): Promise<ScanUpdate> =>
      index.update(files, host(), sources, { now: T0, mode, verifyCopyContents: false })
    /** The anchor at the origin and the live project off it, its log read from the original and copied to a second source. */
    const twoCopies = async (order: readonly Source[]): Promise<{ files: MemoryFileAccess; index: ScanIndex; center: { x: number; y: number } }> => {
      const files = tree()
      anchorRun(files)
      putLive(files)
      const index = ScanIndex.fromSnapshot(null)
      await scan(index, files, CLAUDE)
      await putCopy(files)
      await scan(index, files, order)
      expect(index.entry(LIVE_RUN)?.sourceId).toBe(ORIGINAL.id)
      const center = centers(index)[LIVE]
      if (center === undefined) throw new Error('the live project has no center')
      expect(slotOf(index, ANCHOR)).toEqual(ORIGIN)
      expect(center).not.toEqual(ORIGIN)
      return { files, index, center }
    }
    /** Nothing is held any more: the live project is where it was, and the origin is free. */
    const settled = (index: ScanIndex, center: { x: number; y: number }): void => {
      expect(centers(index)[LIVE]).toEqual(center)
      expect(slotOf(index, ANCHOR)).toBeUndefined()
      expect(index.snapshot().unfinished).toBeUndefined()
    }

    it.each(
      (['its source is removed', 'its original is deleted'] as const).flatMap((gone) =>
        (['original first', 'copy first'] as const).flatMap((order) =>
          (['in memory', 'after a reload'] as const).flatMap((where) =>
            (['incremental', 'full'] as const).map((retry) => ({ gone, order, where, retry })),
          ),
        ),
      ),
    )('keeps the project’s center when $gone, $order, $where, then a $retry rescan', async ({ gone, order, where, retry }) => {
      const both = order === 'original first' ? [ORIGINAL, COPY] : [COPY, ORIGINAL]
      const { files, index: first, center } = await twoCopies(both)
      const sources = gone === 'its source is removed' ? [COPY] : both
      const reloaded = (index: ScanIndex): ScanIndex => {
        if (where === 'in memory') return index
        const next = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
        next.expectSources(ids(sources))
        return next
      }
      files.remove(anchorFile)
      if (gone === 'its source is removed') first.removeSource(ORIGINAL.id)
      else files.remove(liveFile)
      const index = reloaded(first)
      await scan(index, files, sources)
      expect(slotOf(index, LIVE)).toEqual(center)

      const next = reloaded(index)
      await scan(next, files, sources, retry)
      settled(next, center)
      expect(next.entry(LIVE_RUN)?.sourceId).toBe(COPY.id)
      expect(next.entry(LIVE_RUN)?.rootFilePath).toBe(copyFile)

      const mark = files.reads.length
      await scan(next, files, sources)
      expect(files.reads.length - mark).toBe(0)
    })

    it.each(['another source', 'the same source'] as const)('deleting the copy, in %s, leaves the run read from the original', async (where) => {
      const { files, index, center } = await twoCopies([ORIGINAL, COPY])
      const second = where === 'another source' ? copyFile : absPath(`${CLAUDE_ROOT}/-home-dev-projects-moved/${liveFile.split('/').at(-1) ?? ''}`)
      if (where === 'the same source') await putCopy(files, second)
      await scan(index, files, [ORIGINAL, COPY])
      files.remove(anchorFile)
      files.remove(second)
      const result = await scan(index, files, [ORIGINAL, COPY])
      expect(result.removedRunIds).not.toContain(LIVE_RUN)
      expect(index.entry(LIVE_RUN)?.rootFilePath).toBe(liveFile)
      settled(index, center)
    })

    it('a run taken over by the WSL reader’s copy goes back to the local log when that source is removed', async () => {
      const files = tree()
      anchorRun(files)
      putLive(files)
      const index = ScanIndex.fromSnapshot(null)
      await scan(index, files, CLAUDE)
      const center = centers(index)[LIVE]
      await putCopy(files)
      const wsl = ScanIndex.fromSnapshot(null)
      await scan(wsl, files, [COPY])
      index.adoptSources(wsl.snapshot(), [COPY.id])
      expect(index.entry(LIVE_RUN)?.sourceId).toBe(COPY.id)

      files.remove(anchorFile)
      index.removeSource(COPY.id)
      expect(slotOf(index, LIVE)).toEqual(center)
      await scan(index, files, CLAUDE)
      expect(centers(index)[LIVE]).toEqual(center)
      expect(index.entry(LIVE_RUN)?.rootFilePath).toBe(liveFile)
      expect(slotOf(index, ANCHOR)).toBeUndefined()
    })

    it('of two copies left, a scan of either source alone reads its own', async () => {
      const { files, index, center } = await twoCopies([ORIGINAL, COPY])
      const third = source('claude-third', 'claude_code', absPath('/srv/log-third'))
      await putCopy(files, absPath(liveFile.replace(CLAUDE_ROOT, third.rootPath)))
      await scan(index, files, [ORIGINAL, COPY, third])
      index.removeSource(ORIGINAL.id)
      expect(slotOf(index, LIVE)).toEqual(center)
      await scan(index, files, [third])
      expect(index.entry(LIVE_RUN)?.sourceId).toBe(third.id)
      expect(centers(index)[LIVE]).toEqual(center)
    })

    it('a scan cancelled after the original went still leaves the copy’s source to answer', async () => {
      const { files, index, center } = await twoCopies([ORIGINAL, COPY])
      files.remove(anchorFile)
      files.remove(liveFile)
      busyRuns(files, REPO, 1)
      const stop = new AbortController()
      const stopping: FileAccess = {
        ...failing(files, {}),
        readRange: (path, offset, length) => {
          stop.abort()
          return files.readRange(path, offset, length)
        },
      }
      await expect(index.update(stopping, host(), CLAUDE, { now: T0, mode: 'incremental', verifyCopyContents: false, signal: stop.signal })).rejects.toThrow()
      await scan(index, files, CLAUDE)
      expect(slotOf(index, LIVE)).toEqual(center)
      await scan(index, files, [ORIGINAL, COPY])
      settled(index, center)
    })

    it.each(['once', 'there and back'] as const)('a log moved to another source %s, each source scanned alone, keeps its project’s center', async (times) => {
      const files = tree()
      anchorRun(files)
      putLive(files)
      const index = ScanIndex.fromSnapshot(null)
      await scan(index, files, [ORIGINAL, COPY])
      files.mkdir(COPY_ROOT)
      await scan(index, files, [ORIGINAL, COPY])
      const center = centers(index)[LIVE]
      if (center === undefined) throw new Error('the live project has no center')
      files.remove(anchorFile)

      await putCopy(files)
      files.remove(liveFile)
      await scan(index, files, [ORIGINAL])
      expect(slotOf(index, LIVE)).toEqual(center)
      if (times === 'there and back') {
        putLive(files)
        files.remove(copyFile)
      }
      await scan(index, files, [COPY])
      expect(slotOf(index, LIVE)).toEqual(center)
      await scan(index, files, [ORIGINAL, COPY])
      settled(index, center)
    })

    it('a log moved to another source keeps its project’s center when the first source is removed', async () => {
      const files = tree()
      anchorRun(files)
      putLive(files)
      files.mkdir(COPY_ROOT)
      const index = ScanIndex.fromSnapshot(null)
      await scan(index, files, [ORIGINAL, COPY])
      const center = centers(index)[LIVE]
      if (center === undefined) throw new Error('the live project has no center')
      await putCopy(files)
      files.remove(liveFile)
      index.removeSource(ORIGINAL.id)
      await scan(index, files, [COPY])
      settled(index, center)
    })

    it.each(['said to be old', 'of a reader that did not finish'] as const)('a snapshot %s does not free the slot of a log that has moved to its source', async (why) => {
      const files = tree()
      anchorRun(files)
      putLive(files)
      files.mkdir(COPY_ROOT)
      const index = ScanIndex.fromSnapshot(null)
      await scan(index, files, [ORIGINAL, COPY])
      const center = centers(index)[LIVE]
      if (center === undefined) throw new Error('the live project has no center')
      const reader = ScanIndex.fromSnapshot(null)
      await scan(reader, files, [COPY])
      const before = reader.snapshot()
      await putCopy(files)
      files.remove(liveFile)
      const local = { now: T0, mode: 'incremental', verifyCopyContents: false, round: 'all' } as const
      await index.update(files, host(), [ORIGINAL], local)
      if (why === 'said to be old') index.adoptSources(before, [COPY.id], { current: false, round: 'all' })
      else index.adoptSources({ ...before, unfinished: { sources: [COPY.id], runs: [] } }, [COPY.id], { round: 'all' })
      expect(slotOf(index, LIVE)).toEqual(center)
    })

    it('an entry adopted over a local one leaves the local log waiting in the snapshot', async () => {
      const { files, index } = await twoCopies([ORIGINAL, COPY])
      const wsl = ScanIndex.fromSnapshot(null)
      await scan(wsl, files, [COPY])
      index.adoptSources(wsl.snapshot(), [COPY.id])
      expect(index.entry(LIVE_RUN)?.sourceId).toBe(COPY.id)
      expect(index.snapshot().waiting.map((w) => w.path)).toContain(liveFile)
    })

    it('a log the assembler refuses keeps its project’s slot, and is not read again until a launch', async () => {
      const files = tree()
      anchorRun(files)
      putLive(files)
      const index = ScanIndex.fromSnapshot(null)
      await scan(index, files, CLAUDE)
      const center = centers(index)[LIVE]
      files.remove(anchorFile)
      const finish = Object.getOwnPropertyDescriptor(RunAssembler.prototype, 'summarize')?.value as RunAssembler['summarize']
      vi.spyOn(RunAssembler.prototype, 'summarize').mockImplementation(function (this: RunAssembler, fingerprints) {
        if (this.runId === LIVE_RUN) throw new Error('events out of order')
        return finish.call(this, fingerprints)
      })
      const result = await scan(index, files, CLAUDE, 'full')
      expect(result.problems).toContainEqual({ sourceId: ORIGINAL.id, path: liveFile, problem: { kind: 'assembly-failed', why: 'events out of order' } })
      expect(slotOf(index, LIVE)).toEqual(center)
      const mark = files.reads.length
      await scan(index, files, CLAUDE)
      expect(files.reads.length - mark).toBe(0)
      expect(slotOf(index, LIVE)).toEqual(center)

      // The next build takes the log.
      vi.restoreAllMocks()
      const next = ScanIndex.fromSnapshot(roundTrip(index.snapshot()))
      await scan(next, files, CLAUDE)
      if (center === undefined) throw new Error('the live project has no center')
      settled(next, center)
    })
  })

  it('releases a removed project’s slot without moving the others, and reuses the room', async () => {
    const files = tree()
    const index = ScanIndex.fromSnapshot(null)
    newProjectRun(files, '/home/dev/projects/billing-api')
    await update(index, files, host())
    const before = index.snapshot().layout ?? []
    const removed = before.find((row) => row.projectId.includes('billing-api'))
    if (removed === undefined) throw new Error('the fixture project has no layout slot')
    const retained = centers(index)
    files.remove(absPath(`${CLAUDE_ROOT}/-home-dev-projects-billing-api/00000000-0000-4000-8000-0000000009f1.jsonl`))
    await update(index, files, host())
    expect(index.projects().length).toBe(before.length - 1)
    expect(index.snapshot().layout?.some((row) => row.projectId === removed.projectId)).toBe(false)
    for (const [id, center] of Object.entries(retained)) {
      if (id !== removed.projectId) expect(centers(index)[id]).toEqual(center)
    }

    newProjectRun(files, '/home/dev/projects/new-project')
    await update(index, files, host())
    expect(centers(index)['/home/dev/projects/new-project']).toEqual({ x: removed.x, y: removed.y })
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

describe('ScanIndex: a rescan of more runs than stay warm', () => {
  const COUNT = WARM_RUNS + 16
  const sessionOf = (i: number): string => `00000000-0000-4000-8000-${(0x2000 + i).toString(16).padStart(12, '0')}`
  const fixtureSession = '00000000-0000-4000-8000-000000000101'
  const subText = readFileSync(join(FIXTURES, 'claude', SLUG, fixtureSession, 'subagents', 'agent-a0000000000000101.jsonl'), 'utf8')
  const codexText = readFileSync(fixtureCodexRootFile, 'utf8')

  const claudeFile = (i: number): AbsPath => absPath(`${CLAUDE_ROOT}/${SLUG}/${sessionOf(i)}.jsonl`)
  const subFile = (i: number): AbsPath =>
    absPath(`${CLAUDE_ROOT}/${SLUG}/${sessionOf(i)}/subagents/agent-a0000000000000101.jsonl`)
  const codexFile = (i: number): AbsPath => absPath(`${codexDir}/rollout-2026-11-20T10-00-00-${sessionOf(i)}.jsonl`)

  const putClaude = (files: MemoryFileAccess, i: number): void => {
    files.put(claudeFile(i), claudeLine(sessionOf(i), '00000000-0000-4000-8000-000000000a01', '2026-11-20T09:00:00.000Z'), later(i))
  }
  const putSub = (files: MemoryFileAccess, i: number, at: number): void => {
    files.put(subFile(i), subText.replaceAll(fixtureSession, sessionOf(i)), later(at))
  }

  const CHANGES: readonly {
    readonly name: string
    readonly before: (files: MemoryFileAccess, i: number) => void
    readonly change: (files: MemoryFileAccess, i: number) => void
  }[] = [
    {
      name: 'every Claude Code log grows',
      before: putClaude,
      change: (files, i) => {
        files.append(claudeFile(i), claudeLine(sessionOf(i), '00000000-0000-4000-8000-000000000a02', '2026-11-20T09:05:00.000Z'), later(1000 + i))
      },
    },
    {
      name: 'every Codex log grows',
      before: (files, i) => {
        files.put(codexFile(i), codexText.replaceAll('00000000-0000-4000-8000-0000000000d1', sessionOf(i)), later(i))
      },
      change: (files, i) => {
        const last = codexText.trimEnd().split('\n').at(-1) ?? ''
        files.append(codexFile(i), `${last.replaceAll('00000000-0000-4000-8000-0000000000d1', sessionOf(i))}\n`, later(1000 + i))
      },
    },
    {
      name: 'every sub-agent log grows',
      before: (files, i) => {
        putClaude(files, i)
        putSub(files, i, i)
      },
      change: (files, i) => {
        const last = subText.trimEnd().split('\n').at(-1) ?? ''
        files.append(subFile(i), `${last.replaceAll(fixtureSession, sessionOf(i))}\n`, later(1000 + i))
      },
    },
    {
      name: 'a sub-agent log appears in every run',
      before: putClaude,
      change: (files, i) => {
        putSub(files, i, 1000 + i)
      },
    },
  ]

  const byRun = (index: ScanIndex): unknown => [...index.entries()].sort((a, b) => (a.runId < b.runId ? -1 : 1))

  it.each(CHANGES)('reads every run again when $name', async ({ before, change }) => {
    const files = memoryFileAccess(T0)
    for (let i = 0; i < COUNT; i += 1) before(files, i)
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    for (let i = 0; i < COUNT; i += 1) change(files, i)

    const result = await index.update(files, host(), SOURCES, { now: T0, mode: 'incremental', verifyCopyContents: false })

    expect(result.changedRunIds).toHaveLength(COUNT)
    const fresh = ScanIndex.fromSnapshot(null)
    await update(fresh, files, host())
    expect(byRun(index)).toEqual(byRun(fresh))
    expect(index._warm.size).toBeLessThanOrEqual(WARM_RUNS)
  })
})

describe('ScanIndex: what a scan keeps of the heads it read', () => {
  const LIMIT = 32 * 1024 * 1024
  const paths = (count: number): readonly AbsPath[] =>
    Array.from({ length: count }, (_, i) =>
      absPath(`${CLAUDE_ROOT}/${SLUG}/00000000-0000-4000-8000-${(0x3000 + i).toString(16).padStart(12, '0')}.jsonl`),
    )
  /**
   * A one-record run of exactly `size` bytes, padded with blank lines a kilobyte long. A
   * padding of bare newlines is as many lines as bytes, and parsing them took the test past
   * its time limit on a busy machine.
   */
  const putRun = (files: MemoryFileAccess, path: AbsPath, size: number): void => {
    const session = path.slice(path.lastIndexOf('/') + 1, -'.jsonl'.length)
    const line = claudeLine(session, '00000000-0000-4000-8000-000000000a01', '2026-11-20T09:00:00.000Z')
    const blank = `${' '.repeat(1023)}\n`
    files.put(path, `${line}\n${blank.repeat(Math.ceil((size - line.length) / blank.length))}`.slice(0, size))
  }
  const scan = async (count: number, size: number) => {
    const files = memoryFileAccess(T0)
    for (const path of paths(count)) putRun(files, path, size)
    const keep = vi.spyOn(HeadCache.prototype, 'keep')
    const index = ScanIndex.fromSnapshot(null)
    await update(index, files, host())
    expect(index.entries()).toHaveLength(count)
    /** Files read from their start only once: the second use came from the cache. */
    const reused = paths(count).filter((path) => files.reads.filter((r) => r.path === path && r.offset === 0).length === 1)
    return { kept: keep.mock.calls.map(([, bytes]) => bytes.length), reused }
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps no transcript that only assembly read whole', async () => {
    const { kept, reused } = await scan(40, 512 * 1024)
    expect(kept).toEqual([])
    expect(reused).toEqual([])
  })

  it('holds at most 32 MiB of the files a head read took in whole', async () => {
    const size = 60_000
    const { reused } = await scan(600, size)
    expect(reused.length * size).toBeLessThanOrEqual(LIMIT)
    expect(reused.length).toBe(Math.floor(LIMIT / size))
  })
})
