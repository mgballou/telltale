// Random steps against one rule: a project keeps its galaxy center for as long as a source holds
// a log of it, and keeps its slot while the index has no run of it. Logs are added, copied, moved,
// grown and deleted; sources come and go; scans cover one source or all, stop half way, or meet a
// failure; the app is launched again. One source is read by a second index and adopted, as the
// app does with its reader inside WSL. The scans are put together as `ReaderService` does it, one
// round each.
//
// Not covered, since the index cannot know better: a log moved while a scan runs, and a full
// rescan while an Antigravity root has no summary database at all.
//
// A failure prints the shortest list of steps that shows it. LAYOUT_SEQUENCES runs more of them.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { AgySummaryRow } from '../src/agy-head.js'
import { FileAccessError } from '../src/errors.js'
import type { FileAccess } from '../src/file-access.js'
import type { AbsPath, SourceId } from '../src/primitives.js'
import { absPath, instant, sourceId } from '../src/primitives.js'
import type { ScanHost, ScanIndexSnapshot } from '../src/scan-index.js'
import { SCAN_INDEX_FORMAT, ScanIndex, scanIndexSnapshotOf } from '../src/scan-index.js'
import type { Source } from '../src/types/source.js'
import { memoryFileAccess } from './memory-file-access.js'

const SEQUENCES = Number(process.env['LAYOUT_SEQUENCES'] ?? 250)
const FIRST_SEED = Number(process.env['LAYOUT_SEED'] ?? 1)
const STEPS = 30

const T0 = instant(Date.parse('2026-12-03T12:00:00Z'))
const REPO = '/home/dev/projects/example-app'
const TEMPLATE = readFileSync(
  fileURLToPath(new URL('../fixtures/runs/claude/-home-dev-projects-example-app/00000000-0000-4000-8000-000000000101.jsonl', import.meta.url)),
  'utf8',
)
const TRANSCRIPT = readFileSync(
  fileURLToPath(new URL('../fixtures/runs/agy/brain/00000000-0000-4000-8000-0000000000e1/.system_generated/logs/transcript_full.jsonl', import.meta.url)),
  'utf8',
)

const sourceAt = (id: string, runner: Source['runner'], rootPath: string): Source => ({
  id: sourceId(id), label: id, runner, rootPath: absPath(rootPath), fileCount: 0, totalBytes: 0, minStartedAt: null, maxEndedAt: null,
  lastScannedAt: null, malformedLineCount: 0, unreadableFileCount: 0, unknownEventCount: 0, hasRecoveredHistory: false, status: 'ok', hasPlanWindow: false,
})

const IN_WSL = sourceAt('in-wsl', 'claude_code', '/srv/wsl')
const AGY = sourceAt('agy', 'agy', '/srv/agy')
const SOURCES: readonly Source[] = [sourceAt('here', 'claude_code', '/srv/here'), sourceAt('backup', 'claude_code', '/srv/backup'), IN_WSL, AGY]
const CLAUDE_SOURCES = SOURCES.filter((s) => s.runner === 'claude_code')

/* Session n belongs to project n % 4. Project 3's runs are in a worktree, so git names it. */
const SESSIONS = 6
const projectOf = (n: number): string => `/home/dev/projects/p${String(n % 4)}`
const cwdOf = (n: number): string => (n % 4 === 3 ? `${projectOf(n)}-wt` : projectOf(n))
const sessionOf = (n: number): string => `00000000-0000-4000-8000-00000000050${String(n)}`
const logOf = (n: number): string =>
  TEMPLATE.replaceAll('00000000-0000-4000-8000-000000000101', sessionOf(n))
    .replaceAll(JSON.stringify(REPO), JSON.stringify(cwdOf(n)))
    .replaceAll('2026-11-20', `2026-11-1${String(n)}`)
/* Antigravity session n is placed by a summary row (0) or by `history.jsonl` (1). */
const AGY_SESSIONS = 2
const agyProjectOf = (n: number): string => `/home/dev/projects/a${String(n)}`
const agySessionOf = (n: number): string => `00000000-0000-4000-8000-00000000060${String(n)}`
const agyFileOf = (n: number): AbsPath => absPath(`/srv/agy/brain/${agySessionOf(n)}/.system_generated/logs/transcript_full.jsonl`)
const AGY_ROW: AgySummaryRow = {
  conversationId: agySessionOf(0), workspaceUris: [`file://${agyProjectOf(0)}`], parentConversationId: '', nestingDepth: 0, agentName: '',
}
const PROJECTS = new Set([0, 1, 2, 3].map(projectOf).concat([0, 1].map(agyProjectOf)))

const KINDS = ['add', 'add', 'copy', 'copy', 'move', 'move', 'delete', 'delete', 'grow', 'agy', 'source', 'scan-all', 'scan-all', 'scan-one', 'scan-one', 'scan-one', 'relaunch', 'relaunch'] as const
const NO_FAULT = Array.from({ length: 24 }, () => 'none' as const)
const FAULTS = [...NO_FAULT, 'stat', 'list', 'read', 'link', 'root', 'git', 'rows', 'history', 'cancel', 'wsl-down', 'wsl-busy', 'copies'] as const
interface Step {
  readonly kind: (typeof KINDS)[number]
  readonly fault: (typeof FAULTS)[number]
  readonly a: number
  readonly b: number
  readonly c: number
}

/** mulberry32: the same seed gives the same steps. */
function stepsOf(seed: number): Step[] {
  let state = seed
  const next = (n: number): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
  return Array.from({ length: STEPS }, () => ({
    kind: KINDS[next(KINDS.length)] ?? 'add', fault: FAULTS[next(FAULTS.length)] ?? 'none', a: next(720), b: next(720), c: next(720),
  }))
}

const pick = <T>(from: readonly T[], n: number): T | undefined => from[n % Math.max(1, from.length)]
const saved = (index: ScanIndex): ScanIndexSnapshot => {
  const back = scanIndexSnapshotOf(JSON.parse(JSON.stringify(index.snapshot())))
  if (back === null) throw new Error('the snapshot does not read back')
  return back
}

/** Runs the steps; returns what broke, or null. */
async function broken(steps: readonly Step[]): Promise<string | null> {
  const files = memoryFileAccess(T0)
  for (const s of SOURCES) files.mkdir(s.rootPath)
  const logs = new Map<AbsPath, { readonly session: number; readonly source: Source }>()
  const agy = new Set<number>()
  let configured: readonly Source[] = SOURCES
  let app = ScanIndex.fromSnapshot(null)
  app.expectSources(configured.map((s) => s.id))
  let wslFile: ScanIndexSnapshot | null = null
  let clock = Number(T0)
  let round = 0
  const centers = new Map<string, string>()

  const liveNow = (): Set<string> => {
    const on = new Set(configured.map((s) => s.id))
    const live = new Set<string>()
    for (const { session, source } of logs.values()) if (on.has(source.id)) live.add(projectOf(session))
    if (on.has(AGY.id)) for (const n of agy) live.add(agyProjectOf(n))
    return live
  }
  const check = (): string | null => {
    const live = liveNow()
    for (const id of [...centers.keys()]) if (!live.has(id)) centers.delete(id)
    for (const p of app.projects()) {
      if (!live.has(p.id)) continue
      const at = JSON.stringify(p.galaxyCenter)
      const was = centers.get(p.id)
      if (was !== undefined && was !== at) return `${p.id} moved from ${was} to ${at}`
      centers.set(p.id, at)
    }
    // A project missing from the index for now still has its slot: without it, luck decides where it comes back.
    const slots = new Map((app.snapshot().layout ?? []).map((r) => [String(r.projectId), JSON.stringify({ x: r.x, y: r.y })]))
    for (const [id, was] of centers) if (slots.get(id) !== was) return `${id} lost its slot at ${was}`
    return null
  }

  const host = (fault: Step['fault']): ScanHost => ({
    gitCommonDir: (cwd) => {
      if (fault === 'git') return Promise.reject(new Error('git timed out'))
      return Promise.resolve(cwd.endsWith('-wt') ? absPath(`${cwd.slice(0, -3)}/.git`) : null)
    },
    agySummaries: () => (fault === 'rows' ? Promise.reject(new Error('the database is locked')) : Promise.resolve([AGY_ROW])),
  })
  /** The files as one scan sees them, with its fault. `stop` is called at the read a cancel comes in. */
  const view = ({ fault, b, c }: Step, stop: () => void): FileAccess => {
    const io = (path: AbsPath): Promise<never> => Promise.reject(FileAccessError.of('io', path))
    const log = pick([...logs.keys(), ...[...agy].map(agyFileOf)], b)
    const root = pick(configured, b)?.rootPath
    let reads = 0
    let logReads = 0
    return {
      stat: (path) => {
        if (fault === 'stat' && path === log) return io(path)
        if (fault === 'root' && root !== undefined && path.startsWith(root)) return Promise.resolve(null)
        return files.stat(path)
      },
      list: async (dir) => {
        if (fault === 'list' && log?.startsWith(`${dir}/`) === true && (c % 2 === 0 || SOURCES.every((s) => s.rootPath !== dir))) return io(dir)
        if (fault === 'root' && root !== undefined && dir.startsWith(root)) throw FileAccessError.notFound(dir)
        const entries = await files.list(dir)
        return entries.map((e) => (fault === 'link' && e.isDirectory && log?.startsWith(`${dir}/${e.name}/`) === true ? { name: e.name, isDirectory: false, unresolved: true as const } : e))
      },
      readRange: (path, offset, length) => {
        reads += 1
        if (path === log) logReads += 1
        if (fault === 'read' && path === log && (c % 2 === 0 || logReads > 1)) return io(path)
        if (fault === 'history' && path.endsWith('history.jsonl')) return io(path)
        if (fault === 'cancel' && reads > c % 7) stop()
        return files.readRange(path, offset, length)
      },
    }
  }

  /** A scan stopped by its fault, or by the person, ends where it was, as the app's does. */
  const stopped = (step: Step, signal: AbortSignal) => (thrown: unknown): void => {
    if (!signal.aborted && step.fault === 'none') throw thrown
  }
  const scan = async (step: Step, sources: readonly Source[]): Promise<void> => {
    round += 1
    const id = `scan-${String(round)}`
    const mode = step.a % 3 === 0 ? 'full' as const : 'incremental' as const
    const stop = new AbortController()
    const seen = view(step, () => { stop.abort() })
    const options = {
      now: instant(clock), mode, round: id, signal: stop.signal,
      verifyCopyContents: step.c % 4 === 0, partial: step.fault === 'copies',
    }
    const local = async (): Promise<void> => {
      const own = sources.filter((s) => s.id !== IN_WSL.id)
      if (own.length === 0) return
      await app.update(seen, host(step.fault), step.b % 2 === 0 ? own : [...own].reverse(), options).catch(stopped(step, stop.signal))
    }
    const wsl = async (): Promise<void> => {
      if (!sources.some((s) => s.id === IN_WSL.id)) return
      const ids: SourceId[] = [IN_WSL.id]
      if (step.fault === 'wsl-down') {
        // Its last file is taken only when the app holds no run of the source.
        if (wslFile !== null && !app.entries().some((e) => e.sourceId === IN_WSL.id)) app.adoptSources(wslFile, ids, { current: false, round: id })
        return
      }
      if (step.fault === 'wsl-busy') {
        if (wslFile !== null) app.adoptSources(wslFile, ids, { current: false, round: id })
        return
      }
      const reader = ScanIndex.fromSnapshot(wslFile)
      reader.expectSources(ids)
      await reader.update(seen, host(step.fault), [IN_WSL], { ...options, partial: false }).catch(stopped(step, stop.signal))
      wslFile = saved(reader)
      app.adoptSources(wslFile, ids, { current: step.fault !== 'copies', round: id })
    }
    if (step.b % 4 < 2) {
      await local()
      await wsl()
    } else {
      await wsl()
      await local()
    }
  }

  const put = (session: number, source: Source, folder: number): void => {
    const path = absPath(`${source.rootPath}/-folder-${String(folder % 2)}/${sessionOf(session)}.jsonl`)
    files.put(path, logOf(session), instant(clock))
    logs.set(path, { session, source })
  }
  const drop = (path: AbsPath): void => {
    files.remove(path)
    logs.delete(path)
  }

  for (const [i, step] of steps.entries()) {
    const { kind, a, b, c } = step
    clock += 60_000
    const target = pick(CLAUDE_SOURCES, b) ?? IN_WSL
    const held = pick([...logs], a)
    switch (kind) {
      case 'add':
        put(a % SESSIONS, target, c)
        break
      case 'copy':
        if (held !== undefined) put(held[1].session, target, c)
        break
      case 'move':
        if (held !== undefined) {
          drop(held[0])
          put(held[1].session, target, c)
        }
        break
      case 'delete':
        if (held !== undefined) drop(held[0])
        break
      case 'grow':
        if (held !== undefined) files.append(held[0], `${logOf(held[1].session).trimEnd().split('\n').at(-1) ?? ''}\n`, instant(clock))
        break
      case 'agy': {
        const n = a % AGY_SESSIONS
        if (agy.has(n) && b % 2 === 0) {
          files.remove(agyFileOf(n))
          agy.delete(n)
        } else {
          files.put(agyFileOf(n), `${TRANSCRIPT}${'\n'.repeat(b % 3)}`, instant(clock))
          agy.add(n)
        }
        files.put(absPath('/srv/agy/history.jsonl'), `${JSON.stringify({ conversationId: agySessionOf(1), workspace: agyProjectOf(1) })}\n`, T0)
        break
      }
      case 'source': {
        const source = pick(SOURCES, a) ?? AGY
        if (configured.includes(source)) {
          configured = configured.filter((s) => s !== source)
          app.expectSources(configured.map((s) => s.id))
          app.removeSource(source.id)
        } else {
          configured = [...configured, source]
          app.expectSources(configured.map((s) => s.id))
          // The app scans a source as it is added.
          await scan(step, [source])
        }
        break
      }
      case 'scan-all':
        await scan(step, configured)
        break
      case 'scan-one': {
        const source = pick(configured, a)
        if (source !== undefined) await scan(step, [source])
        break
      }
      case 'relaunch': {
        const snapshot = saved(app)
        app = ScanIndex.fromSnapshot(a % 4 === 0 ? { ...snapshot, format: SCAN_INDEX_FORMAT - 1 } : snapshot)
        app.expectSources(configured.map((s) => s.id))
        if (b % 5 === 0) wslFile = null
        break
      }
    }
    const why = check()
    if (why !== null) return `step ${String(i + 1)}: ${why}`
  }

  // With nothing wrong, scans of every source settle: all live projects, and no slot but theirs.
  const calm: Step = { kind: 'scan-all', fault: 'none', a: 1, b: 0, c: 1 }
  for (let i = 0; i < 2; i += 1) {
    clock += 60_000
    await scan(calm, configured)
    const why = check()
    if (why !== null) return `settling: ${why}`
  }
  const live = [...liveNow()].sort()
  const slots = (app.snapshot().layout ?? []).map((r) => String(r.projectId)).sort()
  if (JSON.stringify(slots) !== JSON.stringify(live)) return `settled with slots ${slots.join(', ')} for the live projects ${live.join(', ')}`
  if (!slots.every((id) => PROJECTS.has(id))) return `a slot for no known project: ${slots.join(', ')}`
  return app.snapshot().unfinished === undefined ? null : 'settled with a source unfinished'
}

/** Leaves out every step the failure does without. */
async function shortest(steps: readonly Step[]): Promise<readonly Step[]> {
  let kept = steps
  for (let changed = true; changed; ) {
    changed = false
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const without = kept.filter((_, at) => at !== i)
      if ((await broken(without)) !== null) {
        kept = without
        changed = true
      }
    }
  }
  return kept
}

describe('the galaxy layout, over random steps', () => {
  it(`moves no project that has a live log, in ${String(SEQUENCES)} sequences`, { timeout: 60_000 + SEQUENCES * 100 }, async () => {
    let failures = 0
    let first: string | null = null
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEQUENCES; seed += 1) {
      const steps = stepsOf(seed)
      if ((await broken(steps)) === null) continue
      failures += 1
      if (first !== null) continue
      const short = await shortest(steps)
      first = `seed ${String(seed)}: ${String(await broken(short))}\n${short.map((s) => JSON.stringify(s)).join('\n')}`
    }
    expect(first, `${String(failures)} of ${String(SEQUENCES)} sequences failed; the first, ${String(first)}`).toBeNull()
  })
})
