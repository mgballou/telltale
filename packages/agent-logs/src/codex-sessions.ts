/**
 * **Codex's usage windows, read off the session files it already writes.**
 *
 * Every `token_count` event Codex writes into `$CODEX_HOME/sessions/**` carries
 * `payload.rate_limits`: the five-hour and seven-day windows, each with a
 * `used_percent` and a `resets_at` in epoch seconds.
 *
 * **Reading every line of every file is too slow to poll.** On 2 October the
 * tree was 512 files and 2.6 GB, and a full read took 2.4 s on an idle
 * machine. During a burn the files being written are the big ones and the
 * machine is loaded, and a reader that timed out kept its last figure: 41 of * 812 ticks that night carried no Codex reading, and they were the burns.
 *
 * So this reads as little as the answer needs:
 *
 * - **Newest file first, and stop at a file last written well before the
 *   newest reading.** A file cannot hold an event newer than its own mtime, so
 *   once a reading at `R` is in hand, a file last written before `R` has
 *   nothing newer to give. `HIT_SLACK_MS` reads a little further back than
 *   that, because a limit hit lands seconds after the last reading in its own
 *   file and another session can write one in between.
 * - **The tail of each file, grown only when it holds no reading.** The newest
 *   `token_count` is near the end of a live session, and a 28.8 MB rollout
 *   costs a 256 KiB read rather than the whole file.
 * - **A file unchanged since the last read is not read again.** Its answer is
 *   kept by path, mtime and size.
 *
 * **A `usage_limit_exceeded` turn is a reading too.** On 2 October one turn
 * ended with `task_complete.error.codex_error_info = "usage_limit_exceeded"`,
 * and the last windowed reading before it, 0.3 s earlier, said 99%. The
 * limit is a fact the reading does not state. So the window the hit was
 * against, the fuller of the two in that file's reading before the hit, reads
 * as **100** until its `resets_at`, and the hit is remembered for that long:
 * a newer session can bury the file that held it, and the account is no less
 * shut for that.
 *
 * Lifted from `orrery/apps/daemon/src/codex-sessions.ts`,
 * which is newer than helm-core's copy by
 * `readAt`. Changed in the lift:
 *
 * - **Split.** This file holds the parse and the reader's rules and touches
 *   no disk. The files come in through `CodexSessionFiles`, a two-call stand-in
 *   for the shared file-access adapter, which does not exist yet. The `node:fs`
 *   half is `./node/codex-sessions-node.ts`; a Tauri half would be the same
 *   two calls.
 * - **Exported.** `codexEventOf`, `scanCodexLines`, `hitOf`, `shutUntil` and
 *   `printOf` were private. A full-history scan can call `codexEventOf` on
 *   every line to attach plan readings to the sessions that took them.
 * - **No `as`.** Each line is checked field by field, and a window keeps only
 *   the fields that are numbers.
 * - **A missing reading is a value.** No reading is
 *   `{ kind: 'unavailable', why }`, not `{ reading: null, readAt: null }`.
 *
 * Pure: no Node API, no clock. It typechecks with `"types": []`.
 */

import type { CodexUsagePrint, CodexWindowPrint } from './codex-budget.js'
import { FileAccessError } from './errors.js'
import type { FileAccess } from './file-access.js'
import type { AbsPath, Instant } from './primitives.js'
import { absPath, instant, joinPath } from './primitives.js'

/** How far before the newest reading a file is still read for a limit hit. */
export const HIT_SLACK_MS = 5 * 60_000

/** The first read of a file's tail; doubled until it holds a reading or the whole file. */
export const FIRST_CHUNK = 256 * 1024

/* ---------------------------------------------------------------- events -- */

/** The two windows of one `rate_limits` block. At least one is present. */
export interface CodexLimits {
  readonly primary: CodexWindowPrint | null
  readonly secondary: CodexWindowPrint | null
}

/** A windowed reading: a `token_count` event with at least one window in it. */
export interface CodexReading { readonly at: Instant; readonly limits: CodexLimits }

/** The two events this reads. Every other line is not one of them. */
export type CodexEvent =
  | ({ readonly kind: 'reading' } & CodexReading)
  | { readonly kind: 'limit-hit'; readonly at: Instant }

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const finite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** A window block, keeping only its numeric fields. `null` when it is not an object. */
function windowPrintOf(v: unknown): CodexWindowPrint | null {
  if (!isRecord(v)) return null
  const used = finite(v['used_percent'])
  const minutes = finite(v['window_minutes'])
  const resets = finite(v['resets_at'])
  return {
    ...(used === undefined ? {} : { used_percent: used }),
    ...(minutes === undefined ? {} : { window_minutes: minutes }),
    ...(resets === undefined ? {} : { resets_at: resets }),
  }
}

/** Extract `primary` and `secondary` rate-limit windows from a `rate_limits` block. */
export function codexLimitsOf(limits: unknown): CodexLimits | null {
  if (!isRecord(limits)) return null
  const primary = windowPrintOf(limits['primary'])
  const secondary = windowPrintOf(limits['secondary'])
  if (primary === null && secondary === null) return null
  return { primary, secondary }
}

/**
 * `codex_error_info` is a bare string on CLI 0.156.0; an object keyed by it is
 * the same claim.
 */
export function limitExceeded(error: unknown): boolean {
  if (!isRecord(error)) return false
  const info = error['codex_error_info']
  if (info === 'usage_limit_exceeded') return true
  return isRecord(info) && 'usage_limit_exceeded' in info
}

/**
 * One line, read as a windowed reading or a limit hit. `null` for every other
 * line, and for one that is not JSON or carries no timestamp.
 *
 * **A `token_count` with no window is not a reading.** Codex writes a second
 * `token_count` after the `codex` one, with `limit_id: "premium"` and both
 * windows `null`. Read as a reading, it would bury the real one before it.
 *
 * A cheap substring test runs before the parse, because most lines of a
 * rollout are neither event and some are megabytes long.
 */
export function codexEventOf(line: string): CodexEvent | null {
  const isCount = line.includes('"token_count"') && line.includes('"rate_limits"')
  const isHit = line.includes('usage_limit_exceeded')
  if (!isCount && !isHit) return null

  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(event)) return null

  const stamp = event['timestamp']
  const ms = typeof stamp === 'string' ? Date.parse(stamp) : Number.NaN
  if (!Number.isFinite(ms)) return null
  const at = instant(ms)

  const payload = event['payload']
  if (!isRecord(payload)) return null

  if (payload['type'] === 'token_count') {
    const limits = codexLimitsOf(payload['rate_limits'])
    if (limits === null) return null
    return { kind: 'reading', at, limits }
  }
  if (payload['type'] === 'task_complete' && limitExceeded(payload['error'])) {
    return { kind: 'limit-hit', at }
  }
  return null
}

/* ------------------------------------------------------------------ scan -- */

/**
 * What one file gives: its newest windowed reading, its newest limit hit, and
 * the newest reading at or before that hit, which says which window the hit
 * shut.
 */
export interface CodexFileAnswer {
  readonly reading: CodexReading | null
  readonly hitAt: Instant | null
  readonly beforeHit: CodexReading | null
}

const newest = (rs: readonly CodexReading[]): CodexReading | null =>
  rs.reduce<CodexReading | null>((a, r) => (a === null || r.at > a.at ? r : a), null)

/** Every line of one file, or of its tail, read into one answer. */
export function scanCodexLines(lines: Iterable<string>): CodexFileAnswer {
  const readings: CodexReading[] = []
  let hitAt: Instant | null = null
  for (const line of lines) {
    const event = codexEventOf(line)
    if (event === null) continue
    if (event.kind === 'reading') readings.push({ at: event.at, limits: event.limits })
    else if (hitAt === null || event.at > hitAt) hitAt = event.at
  }
  const hit = hitAt
  return {
    reading: newest(readings),
    hitAt: hit,
    beforeHit: hit === null ? null : newest(readings.filter((r) => r.at <= hit)),
  }
}

/* ------------------------------------------------------------------ hits -- */

/** A standing limit: the window it shut, and when that window opens again, in epoch seconds. */
export interface CodexHit { readonly windowMinutes: number; readonly resetsAt: number }

/** The latest reset each window is shut until, across every standing hit. */
export function shutUntil(hits: Iterable<CodexHit>): Map<number, number> {
  const shut = new Map<number, number>()
  for (const h of hits) {
    shut.set(h.windowMinutes, Math.max(shut.get(h.windowMinutes) ?? 0, h.resetsAt))
  }
  return shut
}

interface FullWindow {
  readonly used_percent: number
  readonly window_minutes: number
  readonly resets_at: number
}

const isFull = (w: CodexWindowPrint | null): w is CodexWindowPrint & FullWindow =>
  w !== null &&
  typeof w.used_percent === 'number' &&
  typeof w.window_minutes === 'number' &&
  typeof w.resets_at === 'number'

/**
 * The window a hit shut: the fuller one in the reading taken just before it.
 *
 * Its `resets_at` is capped at one window length past the hit. A window
 * resets within its own length, and a value past that, such as epoch
 * milliseconds where seconds belong, would otherwise read the window as shut
 * for as long as the process runs.
 */
export function hitOf(reading: CodexReading | null, hitAt: Instant): CodexHit | null {
  if (reading === null) return null
  let fullest: FullWindow | null = null
  for (const w of [reading.limits.primary, reading.limits.secondary]) {
    if (isFull(w) && (fullest === null || w.used_percent > fullest.used_percent)) fullest = w
  }
  if (fullest === null) return null
  const minutes = fullest.window_minutes
  return {
    windowMinutes: minutes,
    resetsAt: Math.min(fullest.resets_at, hitAt / 1000 + minutes * 60),
  }
}

/* ----------------------------------------------------------------- print -- */

/**
 * The newest reading as a print, with each window marked `reset` once its
 * `resets_at` has passed, and any window a standing hit shut read as at least
 * 100 until the hit's reset.
 */
export function printOf(
  best: CodexReading | null,
  shut: ReadonlyMap<number, number>,
  now: Instant,
  why = 'no session carries a windowed reading',
): CodexUsagePrint {
  if (best === null) return { kind: 'unavailable', why }

  const nowSec = now / 1000
  const windows: CodexWindowPrint[] = []
  for (const w of [best.limits.primary, best.limits.secondary]) {
    if (w === null) continue
    const minutes = w.window_minutes
    const until = minutes === undefined ? undefined : shut.get(minutes)
    if (minutes !== undefined && until !== undefined && until > nowSec) {
      windows.push({
        used_percent: Math.max(w.used_percent ?? 0, 100),
        window_minutes: minutes,
        resets_at: until,
        reset: false,
      })
      continue
    }
    windows.push({ ...w, reset: w.resets_at !== undefined && w.resets_at <= nowSec })
  }
  return { kind: 'read', readAt: best.at, windows }
}

/* ----------------------------------------------------------------- files -- */

/** One rollout file as listed: where it is, when it was last written, how long it is. */
export interface RolloutFile {
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
}

/**
 * The two calls the reader makes on a sessions folder. Node implements them
 * with `node:fs` in `./node/codex-sessions-node.ts`; a webview would
 * implement them with its own file API.
 */
export interface CodexSessionFiles {
  /** Every `rollout-*.jsonl` under the folder, in any order. None when the folder is missing. */
  readonly rollouts: () => Promise<readonly RolloutFile[]>
  /**
   * Bytes `start` to `end` of a file, decoded as UTF-8. It may throw when the
   * file cannot be read; the reader then skips the file for this call.
   */
  readonly readText: (path: string, start: number, end: number) => Promise<string>
}

/** `rollout-<start time>-<session id>.jsonl`. */
export const isRolloutName = (name: string): boolean =>
  name.startsWith('rollout-') && name.endsWith('.jsonl')

async function rolloutsUnder(files: FileAccess, dir: AbsPath): Promise<readonly RolloutFile[]> {
  let entries
  try {
    entries = await files.list(dir)
  } catch (thrown) {
    if (
      thrown instanceof FileAccessError &&
      (thrown.reason === 'not-found' ||
        thrown.reason === 'permission-denied' ||
        thrown.reason === 'not-a-directory')
    ) {
      return []
    }
    throw thrown
  }

  const found = await Promise.all(
    entries.map(async (entry): Promise<readonly RolloutFile[]> => {
      const full = joinPath(dir, entry.name)
      if (entry.isDirectory) return rolloutsUnder(files, full)
      if (!isRolloutName(entry.name)) return []
      const info = await files.stat(full)
      if (info === null || info.isDirectory) return []
      return [{ path: full, mtimeMs: info.mtimeMs, size: info.sizeBytes }]
    }),
  )
  return found.flat()
}

/**
 * `CodexSessionFiles` backed by a `FileAccess` adapter. A folder that is not
 * there lists no files, and a file that vanished between listing and `stat` is
 * left out.
 */
export function codexSessionFilesOf(files: FileAccess, sessionsDir: AbsPath): CodexSessionFiles {
  const decoder = new TextDecoder('utf-8')
  return {
    rollouts: () => rolloutsUnder(files, sessionsDir),
    readText: async (path, start, end) => {
      const length = Math.max(0, end - start)
      const bytes = await files.readRange(absPath(path), start, length)
      return decoder.decode(bytes)
    },
  }
}

/**
 * The newest windowed reading and the newest limit hit in a file's tail,
 * reading further back only while the tail holds no reading. `null` when the
 * file could not be read.
 *
 * A tail that starts mid-line starts with a fragment, and a fragment is not
 * an event, so it is dropped. If the cut falls inside a multi-byte character,
 * the decoder's replacement character lands in that fragment and goes with it.
 */
export async function readCodexTail(
  files: CodexSessionFiles,
  path: string,
  size: number,
): Promise<CodexFileAnswer | null> {
  let chunk = FIRST_CHUNK
  for (;;) {
    const start = Math.max(0, size - chunk)
    let text: string
    try {
      text = await files.readText(path, start, size)
    } catch {
      return null
    }
    const lines = text.split('\n')
    if (start > 0) lines.shift()
    const answer = scanCodexLines(lines)
    if (answer.reading !== null || start === 0) return answer
    chunk *= 2
  }
}

/* ---------------------------------------------------------------- reader -- */

/** One read of the sessions folder, as of `now`. */
export type CodexSessionsReader = (now: Instant) => Promise<CodexUsagePrint>

interface Cached {
  readonly mtimeMs: number
  readonly size: number
  readonly answer: CodexFileAnswer
}

/**
 * A reader over one sessions folder. Stateful by design: it keeps each file's
 * last answer and every limit hit until its window resets, so build one per
 * process and call it every tick.
 */
export function codexSessionsReader(files: CodexSessionFiles): CodexSessionsReader {
  const cache = new Map<string, Cached>()
  /** Each standing hit by the file that recorded it, so that file can take it back. */
  const hits = new Map<string, CodexHit>()

  return async (now) => {
    const listed = [...(await files.rollouts())].sort((a, b) => b.mtimeMs - a.mtimeMs)

    /**
     * A file gone from the tree has no answer worth keeping, and a process
     * that runs for weeks would otherwise keep one per session ever read. Its
     * hit is kept: the account is no less shut for the file being gone.
     */
    const present = new Set(listed.map((f) => f.path))
    for (const path of cache.keys()) if (!present.has(path)) cache.delete(path)

    let best: CodexReading | null = null
    const seen: CodexReading[] = []
    const orphanHits: { readonly path: string; readonly at: Instant }[] = []
    for (const f of listed) {
      if (best !== null && f.mtimeMs < best.at - HIT_SLACK_MS) break

      const known = cache.get(f.path)
      const answer =
        known?.mtimeMs === f.mtimeMs && known.size === f.size
          ? known.answer
          : await readCodexTail(files, f.path, f.size)
      if (answer === null) continue
      cache.set(f.path, { mtimeMs: f.mtimeMs, size: f.size, answer })

      if (answer.reading !== null) seen.push(answer.reading)
      if (answer.reading !== null && (best === null || answer.reading.at > best.at)) {
        best = answer.reading
      }
      /**
       * **A hit stands only while nothing in its own session was read after
       * it.** A session that goes on past a reset writes readings after its
       * hit; read as the fuller window of the newest one, a post-reset 0% on
       * the five-hour window pinned the week at 100 for days. Five of 17 hit
       * files on one machine go on that way.
       *
       * The same goes for a hit already remembered: a session read once at
       * its hit and read again past it takes the hit back.
       */
      if (answer.hitAt === null || (answer.reading !== null && answer.reading.at > answer.hitAt)) {
        hits.delete(f.path)
        continue
      }
      if (answer.beforeHit === null) {
        orphanHits.push({ path: f.path, at: answer.hitAt })
        continue
      }
      remember(hits, f.path, hitOf(answer.beforeHit, answer.hitAt))
    }

    /**
     * A session that hit the limit before it wrote a windowed reading of its
     * own, one started into an account already shut, is read against the
     * newest reading any session took at or before its hit.
     */
    for (const { path, at } of orphanHits) {
      remember(hits, path, hitOf(newest(seen.filter((r) => r.at <= at)), at))
    }

    const nowSec = now / 1000
    for (const [path, hit] of hits) if (hit.resetsAt <= nowSec) hits.delete(path)

    const why =
      listed.length === 0
        ? 'no rollout files in the sessions folder'
        : 'no session carries a windowed reading'
    return printOf(best, shutUntil(hits.values()), now, why)
  }
}

function remember(hits: Map<string, CodexHit>, path: string, hit: CodexHit | null): void {
  if (hit !== null) hits.set(path, hit)
}
