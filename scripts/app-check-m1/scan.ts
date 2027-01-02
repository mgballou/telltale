// `scan`: the reader scans your three WSL sources in the built app, keeps its index
// between launches, and reports progress.
//
//   node scripts/app-check.mjs scan --cold   a first full scan in a fresh profile
//   node scripts/app-check.mjs scan --warm   the index loads from the snapshot; the launch
//                                            rescan finds nothing new; a cancel stops reads
//
// Registered by `scripts/app-check/checks/scan.ts`. Runs under Windows Node next to the app.
// It reads the reader's events from `performance.mark('runs:reader-event')`, which the scan
// readout sets for each one, and the reader's notes from `runs:reader-note`.
//
// `--cold` copies the snapshot it made to %LOCALAPPDATA%\run-explorer-build\scan-check\, on
// the Windows disk and outside the repo, and `--warm` starts from that copy, so a warm run
// does not repeat the cold one. The check adds the
// three folders through `add_source_folder` and reloads the page, so the reader starts again
// with its snapshot and the sources Rust still holds: a launch in all but the process.
// It prints counts, sizes and timings only, never a path below a root.

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { MANIFEST } from '../app-check-m2/corpus.ts'
import { prepareCorpusProfile } from '../app-check-m2/corpus-check.ts'
import { holdSources, judgeFirstScan, keepWarmSeed, movementOf, wslIndexesIn } from './first-scan.ts'

export type Runner = 'claude_code' | 'codex' | 'agy'
export const RUNNERS: readonly Runner[] = ['claude_code', 'codex', 'agy']
const ROOT_OF: Readonly<Record<Runner, string>> = {
  claude_code: '.claude\\projects',
  codex: '.codex\\sessions',
  agy: '.gemini\\antigravity-cli',
}

export const SNAPSHOT = 'scan-index.json'
export const SOURCES_CONFIG = 'sources.json'

/**
 * `--warm` only: the profile as the last `--cold` left it (snapshot, WSL index, source list),
 * put in place before the app starts, so its launch is a relaunch.
 */
export function seedWarmProfile(profile: string, args: readonly string[]): void {
  if (!args.includes('--warm')) return
  const keep = savedSnapshot()
  if (!existsSync(keep)) throw new Error(`No saved snapshot at ${keep}: run scan --cold first`)
  const dir = join(keep, '..')
  mkdirSync(join(profile, 'data'), { recursive: true })
  mkdirSync(join(profile, 'config'), { recursive: true })
  copyFileSync(keep, join(profile, 'data', SNAPSHOT))
  for (const name of wslIndexesIn(dir)) copyFileSync(join(dir, name), join(profile, 'data', name))
  if (!existsSync(join(dir, SOURCES_CONFIG))) throw new Error(`No saved ${SOURCES_CONFIG} beside the snapshot: run scan --cold first`)
  copyFileSync(join(dir, SOURCES_CONFIG), join(profile, 'config', SOURCES_CONFIG))
}

export interface Mark {
  readonly name: string
  readonly at: number
  readonly detail: Record<string, unknown>
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
export const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** wsl.exe writes its own messages in UTF-16; drop the NULs so they read as text. */
const readable = (text: string): string => text.replace(/\0/g, '').trim()

/** The distro this file sits in and its user's home, as `files.ts` finds them. */
export function wslPlace(): { readonly distro: string; readonly home: string } {
  const here = fileURLToPath(import.meta.url)
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)\\/i.exec(here)
  if (match?.[1] === undefined) throw new Error(`This check must run from the WSL share; it is at ${here}`)
  const distro = match[1]
  let last = ''
  // Under load, WSL can fail to start a program; try up to four times, as win.py does.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const result = spawnSync('wsl.exe', ['-d', distro, '--', 'bash', '-lc', 'printf %s "$HOME"'], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    })
    const home = result.stdout.trim()
    if (result.status === 0 && home.startsWith('/')) return { distro, home }
    last = readable(result.stderr || result.stdout).slice(-300)
  }
  throw new Error(`WSL gave no home folder for ${distro}: ${last}`)
}

export function rootsOf(place: { readonly distro: string; readonly home: string }): Readonly<Record<Runner, string>> {
  const base = `\\\\wsl.localhost\\${place.distro}${place.home.replace(/\//g, '\\')}`
  return { claude_code: `${base}\\${ROOT_OF.claude_code}`, codex: `${base}\\${ROOT_OF.codex}`, agy: `${base}\\${ROOT_OF.agy}` }
}

export function savedSnapshot(): string {
  const local = process.env['LOCALAPPDATA']
  if (local === undefined || local === '') throw new Error('LOCALAPPDATA is not set')
  return join(local, 'run-explorer-build', 'scan-check', SNAPSHOT)
}

/** Calls a Tauri command in the page; its error text, or null. The page code is a string: no DOM types here. */
export async function invokeError(ctx: CheckContext, command: string, args: Record<string, unknown>): Promise<string | null> {
  const answer: unknown = await ctx.page.evaluate(`(async () => {
    try {
      await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
      return { error: null }
    } catch (thrown) {
      return { error: typeof thrown === 'string' ? thrown : thrown instanceof Error ? thrown.message : JSON.stringify(thrown) }
    }
  })()`)
  if (!isRecord(answer)) throw new Error(`The page answered ${JSON.stringify(answer)}`)
  return answer['error'] === null ? null : str(answer['error']) || JSON.stringify(answer['error'])
}

export async function addFolders(ctx: CheckContext, roots: Readonly<Record<Runner, string>>): Promise<void> {
  for (const runner of RUNNERS) {
    const refused = await invokeError(ctx, 'add_source_folder', { path: roots[runner], runner })
    if (refused !== null) throw new Error(`add_source_folder refused the ${runner} folder: ${refused}`)
  }
}

/** The page's `runs:*` marks from index `from` on, with their details. */
export async function marksFrom(ctx: CheckContext, name: string, from: number): Promise<Mark[]> {
  const raw: unknown = await ctx.page.evaluate(
    `(() => { const entries = performance.getEntriesByName(${JSON.stringify(name)}).slice(${String(from)}).map((e) => ({ name: e.name, at: e.startTime, detail: e.detail })); if (${JSON.stringify(name)} === 'runs:river-frame') performance.clearMarks(${JSON.stringify(name)}); return entries })()`,
  )
  if (!Array.isArray(raw)) return []
  return raw.flatMap((m: unknown) => (isRecord(m) && isRecord(m['detail']) ? [{ name: str(m['name']), at: num(m['at']), detail: m['detail'] }] : []))
}

/**
 * Fails when this page's reader could not reach a WSL reader: its sources then show only what
 * a reader last saved, which after a `SCAN_INDEX_FORMAT` change can be nothing, and every count
 * after that misleads. Names the outcome and time only; its `why` can hold paths.
 */
export async function noUnreachableWsl(ctx: CheckContext): Promise<void> {
  const bad = (await marksFrom(ctx, 'runs:reader-note', 0)).find((n) => n.detail['kind'] === 'wsl-scanned' && n.detail['outcome'] === 'unreachable')
  if (bad !== undefined) throw new Error(`The WSL reader could not be reached (unreachable after ${String(num(bad.detail['ms']))} ms), so its sources were not scanned`)
}

/**
 * Opens the readouts route and waits for one readout. The app is often still loading its
 * first page when a check starts, and a hash change then lands in a context the load
 * replaces ("Execution context was destroyed"), so wait for the load and try again.
 */
export async function openReadouts(ctx: CheckContext, testId: string): Promise<void> {
  let last = ''
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await ctx.page.waitForLoadState('load')
      await ctx.page.evaluate("window.location.hash = '#/readouts'")
      await ctx.page.getByTestId(testId).waitFor({ timeout: 10_000 })
      return
    } catch (thrown) {
      last = thrown instanceof Error ? thrown.message : String(thrown)
      await sleep(1000)
    }
  }
  throw new Error(`The readouts route never showed ${testId}: ${last}`)
}

/** Watches the reader's events and notes as they land in the page. */
export class Stream {
  readonly events: Mark[] = []
  readonly notes: Mark[] = []
  #lastChange = Date.now()
  #lastPrint = 0

  readonly ctx: CheckContext

  constructor(ctx: CheckContext) {
    this.ctx = ctx
  }

  async poll(): Promise<void> {
    const events = await marksFrom(this.ctx, 'runs:reader-event', this.events.length)
    const notes = await marksFrom(this.ctx, 'runs:reader-note', this.notes.length)
    if (events.length + notes.length > 0) this.#lastChange = Date.now()
    this.events.push(...events)
    this.notes.push(...notes)
  }

  /** Polls until `done` finds a mark, printing progress every five seconds. Fails after a quiet `timeoutSeconds`. */
  async until(what: string, done: () => Mark | undefined): Promise<Mark> {
    for (;;) {
      await this.poll()
      const found = done()
      if (found !== undefined) return found
      if (Date.now() - this.#lastChange > this.ctx.timeoutSeconds * 1000) {
        throw new Error(`No reader event for ${String(this.ctx.timeoutSeconds)} s while waiting for ${what}`)
      }
      if (Date.now() - this.#lastPrint > 5000) {
        this.#lastPrint = Date.now()
        const p = this.progressNow()
        if (p !== null) this.ctx.info('progress', p)
      }
      await sleep(500)
    }
  }

  /** The newest progress of each source, summed. */
  progressNow(): string | null {
    const latest = new Map<string, Record<string, unknown>>()
    for (const e of this.events) {
      if (e.detail['kind'] === 'scan-progress' && isRecord(e.detail['progress'])) {
        latest.set(str(e.detail['progress']['sourceId']), e.detail['progress'])
      }
    }
    if (latest.size === 0) return null
    let files = 0
    let total = 0
    let bytes = 0
    let runs = 0
    for (const p of latest.values()) {
      files += num(p['filesDone'])
      total += num(p['filesTotal'])
      bytes += num(p['bytesDone'])
      runs += num(p['runsIndexed'])
    }
    return `${String(files)} of ${String(total)} files, ${(bytes / 1e6).toFixed(1)} MB read, ${String(runs)} runs indexed`
  }

  of(kind: string, after = 0): Mark[] {
    return this.events.slice(after).filter((e) => e.detail['kind'] === kind)
  }

  note(kind: string): Mark | undefined {
    return this.notes.filter((n) => n.detail['kind'] === kind).at(-1)
  }
}

/** The most marks that fall in any one-second window. */
export function mostInASecond(marks: readonly Mark[]): number {
  let most = 0
  for (let i = 0, j = 0; i < marks.length; i += 1) {
    while ((marks[i]?.at ?? 0) - (marks[j]?.at ?? 0) >= 1000) j += 1
    most = Math.max(most, i - j + 1)
  }
  return most
}

export interface Memory {
  /** The largest sum of working sets seen in one sample, in bytes. */
  sampledPeak: number
  /** Each process's own peak working set, summed, at the last sample: an upper bound. */
  processPeaks: number
  processes: number
}

/** runs.exe and every process below it (WebView2's browser, renderer and helpers). */
function sampleMemory(pid: number, memory: Memory): void {
  const script = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,PeakWorkingSetSize
$ids = @(${String(pid)}); $grew = $true
while ($grew) { $grew = $false; foreach ($p in $all) { if (($ids -contains $p.ParentProcessId) -and -not ($ids -contains $p.ProcessId)) { $ids += $p.ProcessId; $grew = $true } } }
$mine = $all | Where-Object { $ids -contains $_.ProcessId }
"$(($mine | Measure-Object WorkingSetSize -Sum).Sum) $(($mine | Measure-Object PeakWorkingSetSize -Sum).Sum) $($mine.Count)"`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  })
  const [now, peaks, count] = result.stdout.trim().split(/\s+/).map(Number)
  if (now === undefined || !Number.isFinite(now)) return
  memory.sampledPeak = Math.max(memory.sampledPeak, now)
  // PeakWorkingSetSize is in kilobytes.
  if (peaks !== undefined && Number.isFinite(peaks)) memory.processPeaks = Math.max(memory.processPeaks, peaks * 1024)
  if (count !== undefined && Number.isFinite(count)) memory.processes = Math.max(memory.processes, count)
}

/** Samples memory every few seconds until stopped. */
export function watchMemory(pid: number): { readonly memory: Memory; stop(): Memory } {
  const memory: Memory = { sampledPeak: 0, processPeaks: 0, processes: 0 }
  sampleMemory(pid, memory)
  const timer = setInterval(() => {
    sampleMemory(pid, memory)
  }, 5000)
  // A step that throws never reaches stop(); the timer must not keep the driver alive.
  timer.unref()
  return {
    memory,
    stop() {
      clearInterval(timer)
      sampleMemory(pid, memory)
      return memory
    },
  }
}

export const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`
export const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`

export function reportSnapshotLoaded(ctx: CheckContext, loaded: Mark): void {
  const d = loaded.detail
  ctx.info('snapshot loaded', `${str(d['state'])}: ${mb(num(d['bytes']))}, ${String(num(d['runs']))} runs`)
  ctx.timing('snapshot read (Rust to worker)', num(d['readMs']))
  ctx.timing('snapshot parse and load', num(d['parseMs']))
  ctx.timing('snapshot load total', num(d['readMs']) + num(d['parseMs']))
}

export function reportScan(ctx: CheckContext, stream: Stream, startedAt: number, label: string): Mark {
  const finished = stream.of('scan-finished', startedAt).at(0)
  if (finished === undefined) throw new Error('no scan-finished')
  const progress = stream.of('scan-progress', startedAt)
  const changes = stream.of('index-changed', startedAt)
  const problems = stream.of('scan-problem', startedAt)
  ctx.info(`${label}: outcome`, str(finished.detail['outcome']))
  ctx.timing(`${label}: time to finish (reader)`, num(finished.detail['elapsed']))
  ctx.info(`${label}: progress events`, `${String(progress.length)}, at most ${String(mostInASecond(progress))} in any second`)
  const gaps = changes.slice(1).map((c, i) => c.at - (changes[i]?.at ?? 0))
  ctx.info(
    `${label}: index-changed events`,
    `${String(changes.length)}${gaps.length > 0 ? `, closest two ${String(Math.round(Math.min(...gaps)))} ms apart` : ''}`,
  )
  ctx.info(`${label}: problems reported`, String(problems.length))
  const kinds = new Map<string, number>()
  for (const p of problems) {
    const problem = isRecord(p.detail['report']) && isRecord(p.detail['report']['problem']) ? p.detail['report']['problem'] : {}
    const kind = str(problem['kind'])
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  if (kinds.size > 0) ctx.info(`${label}: problem kinds`, [...kinds].map(([k, n]) => `${k} ${String(n)}`).join(', '))
  const wsl = stream.note('wsl-scanned')
  if (wsl !== undefined) {
    const d = wsl.detail
    ctx.info(`${label}: WSL reader`, `${str(d['outcome'])} in ${str(d['distro'])}${str(d['why']) === '' ? '' : `: ${str(d['why'])}`}`)
    ctx.timing(`${label}: WSL reader, ask to exit (worker)`, num(d['ms']))
    ctx.timing(`${label}: WSL reader, scan inside WSL`, num(d['scanMs']))
    ctx.timing(`${label}: WSL reader, index load`, num(d['loadMs']))
    ctx.timing(`${label}: WSL reader, index save`, num(d['saveMs']))
    ctx.info(`${label}: WSL reader read`, `${String(num(d['filesRead']))} files, ${mb(num(d['bytesRead']))}; ${String(num(d['runs']))} runs`)
  }
  const settled = stream.note('scan-settled')
  if (settled !== undefined) {
    ctx.info(`${label}: runs indexed`, String(num(settled.detail['runs'])))
    ctx.info(`${label}: files tracked`, String(num(settled.detail['files'])))
    ctx.info(`${label}: runs changed, removed`, `${String(num(settled.detail['changedRuns']))}, ${String(num(settled.detail['removedRuns']))}`)
    const io = isRecord(settled.detail['io']) ? settled.detail['io'] : {}
    ctx.info(
      `${label}: reads`,
      `${String(num(io['reads']))} reads (${String(num(io['readsAheadUsed']))} of ${String(num(io['readsAhead']))} read ahead were used), ${mb(num(io['bytesRead']))}; ${String(num(io['listings']))} listings; ${String(num(io['stats']))} stats, ${String(num(io['statsFromListings']))} from listings; ${String(num(io['failedBatches']))} batches of reads failed`,
    )
  }
  return finished
}

let putSourcesBack: (() => void) | null = null

async function cold(ctx: CheckContext, roots: Readonly<Record<Runner, string>> | null, corpus: boolean): Promise<void> {
  // The app opens on a screen (the Index) and its launch scan starts before the readouts
  // route mounts, and only the mounted readout marks reader events. Start the reader again
  // with the readout open, so the check sees the scan from its start. The in-app reader's
  // first launch has read for a second at most and saved no snapshot; the next step checks
  // that. The WSL reader's first job does not stop at the reload: it runs in Rust, and the
  // reloaded page's job waits its turn. The measured wall time spans the scan's start and
  // finish events, not the time spent opening the readout.
  // The corpus run starts with no folders (`holdSources`), so nothing has been read or saved yet.
  const memory = watchMemory(ctx.pid)
  await ctx.step('start the reader again with the readout open', async () => {
    // DevTools can connect before the app has left its blank page.
    await ctx.page.waitForURL((at) => at.protocol !== 'about:')
    const url = ctx.page.url()
    if (corpus) {
      await ctx.page.goto('about:blank')
      putSourcesBack?.()
      await ctx.page.goto(url)
    } else await ctx.page.reload()
    await openReadouts(ctx, 'scan-readout')
  })
  const stream = new Stream(ctx)

  await ctx.step('a fresh profile has no saved index', async () => {
    const loaded = await stream.until('snapshot-loaded', () => stream.note('snapshot-loaded'))
    if (loaded.detail['state'] !== 'none') throw new Error(`The reader loaded a snapshot (${str(loaded.detail['state'])}) from a fresh profile`)
  })

  // The corpus check preloads a fictional source list into this fresh profile.
  if (!corpus) {
    if (roots === null) throw new Error('The cold scan has no source roots')
    await ctx.step('add the three folders', () => addFolders(ctx, roots))
  }

  // The launch asks for an incremental scan; over an empty index that reads every file.
  const started = await ctx.step('a first scan of every file starts', async () => {
    const mark = await stream.until('scan-started', () => {
      const first = stream.of('scan-started')[0]
      if (first === undefined && stream.of('scan-progress').length > 0) throw new Error('Progress came with no scan-started: the readout opened after the scan began')
      return first
    })
    const ids = Array.isArray(mark.detail['sourceIds']) ? mark.detail['sourceIds'].length : 0
    ctx.info('scan', `${str(mark.detail['scanId'])}, ${String(ids)} sources, mode ${str(mark.detail['mode'])} over an empty index`)
    return mark
  })
  const startIndex = stream.events.indexOf(started)

  const finished = await ctx.step('the scan finishes, reporting progress', async () => {
    const result = await stream.until('scan-finished', () => stream.of('scan-finished', startIndex)[0])
    if (result.detail['outcome'] !== 'done') throw new Error(`The scan ended ${str(result.detail['outcome'])}: ${JSON.stringify(result.detail['error'] ?? null)}`)
    return result
  })
  const wallMs = finished.at - started.at
  ctx.timing('first scan: scan-started to scan-finished (wall)', wallMs)
  const peak = memory.stop()

  reportScan(ctx, stream, startIndex, 'cold scan')
  {
    const rows = new Map<string, { planned: number | null; last: number }>()
    for (const e of stream.of('scan-progress', startIndex)) {
      const p = e.detail['progress']
      if (!isRecord(p)) continue
      const row = rows.get(str(p['sourceId'])) ?? { planned: null, last: e.at }
      if (row.planned === null && typeof p['bytesTotal'] === 'number') row.planned = e.at
      row.last = e.at
      rows.set(str(p['sourceId']), row)
    }
    let prep = 0
    let assembly = 0
    let end = started.at
    for (const row of rows.values()) {
      prep += (row.planned ?? row.last) - end
      assembly += row.last - (row.planned ?? row.last)
      end = row.last
    }
    ctx.info('where the time goes', `waiting for logs to be found and opened ${secs(prep)}; assembly ${secs(assembly)}; after the last source ${secs(finished.at - end)}; ${String(rows.size)} sources`)
  }
  const moved = movementOf(
    stream.of('scan-progress', startIndex).flatMap((e) => {
      const p = e.detail['progress']
      return isRecord(p) ? [{ at: e.at, sourceId: str(p['sourceId']), filesDone: num(p['filesDone']), runsIndexed: num(p['runsIndexed']) }] : []
    }),
    started.at,
    finished.at,
  )
  ctx.info(
    'the count',
    `stood still for at most ${secs(moved.longestStillMs)}, from ${secs(moved.stillFromMs)} in; went backward ${String(moved.backward)} times; first run at ${moved.firstRunMs === null ? 'no time' : secs(moved.firstRunMs)}, last log opened at ${secs(moved.lastOpenedMs)}`,
  )
  ctx.info('peak memory', `${mb(peak.sampledPeak)} largest sampled working set over ${String(peak.processes)} processes; ${mb(peak.processPeaks)} if every process peaked at once`)

  await ctx.step('progress kept to ten a second', () => {
    const most = mostInASecond(stream.of('scan-progress', startIndex))
    if (most > 10) throw new Error(`${String(most)} scan-progress events fell in one second`)
    return Promise.resolve()
  })

  await ctx.step('the snapshot is saved', async () => {
    await stream.until('snapshot-saved', () => stream.note('snapshot-saved') ?? stream.note('snapshot-failed'))
    const failed = stream.note('snapshot-failed')
    if (failed !== undefined) throw new Error(`The snapshot was not saved: ${str(failed.detail['why'])}`)
    const saved = stream.note('snapshot-saved')
    ctx.info('snapshot saved', `${mb(num(saved?.detail['bytes']))}, ${String(num(saved?.detail['runs']))} runs`)
    ctx.timing('snapshot write (worker to disk)', num(saved?.detail['ms']))
    const file = join(ctx.profile, 'data', SNAPSHOT)
    if (!existsSync(file)) throw new Error(`No ${SNAPSHOT} in the profile's data folder`)
    const indexes = keepWarmSeed(ctx.profile, savedSnapshot(), corpus)
    ctx.info('snapshot file', `${mb(statSync(file).size)} in the profile's data folder; ${corpus ? 'not kept for scan --warm' : 'copied for scan --warm'}`)
    for (const name of indexes) ctx.info('WSL index file', `${name}: ${mb(statSync(join(ctx.profile, 'data', name)).size)}; copied for scan --warm`)
  })

  if (corpus) {
    await ctx.step('the 10,000-run first scan saved every run and meets both targets', () => {
      const manifest: unknown = JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8'))
      const scan = {
        manifestRuns: isRecord(manifest) ? num(manifest['runs']) : 0,
        savedRuns: num(stream.note('snapshot-saved')?.detail['runs']),
        wallMs,
        peakBytes: peak.sampledPeak,
        processes: peak.processes,
      }
      ctx.info('fictional corpus indexed', `${String(scan.savedRuns)} of ${String(scan.manifestRuns)} runs`)
      judgeFirstScan(scan)
      return Promise.resolve()
    })
  }

  await ctx.step('screenshot', async () => {
    await ctx.screenshot('scan-cold')
  })
}

export interface Rescan {
  readonly elapsedMs: number
  readonly changes: number
}

export async function launchRescan(ctx: CheckContext, stream: Stream, label: string): Promise<Rescan> {
  const started = await stream.until('scan-started', () => stream.of('scan-started')[0])
  if (started.detail['mode'] !== 'incremental') throw new Error(`The launch rescan ran in ${str(started.detail['mode'])} mode`)
  const from = stream.events.indexOf(started)
  await stream.until('scan-finished', () => stream.of('scan-finished', from)[0])
  await stream.until('scan-settled', () => stream.note('scan-settled'))
  const finished = reportScan(ctx, stream, from, label)
  const changes = stream.of('index-changed', from)
  const elapsed = num(finished.detail['elapsed'])
  ctx.info(`${label}: under 1 s`, elapsed < 1000 ? 'yes' : `no (${secs(elapsed)})`)
  ctx.info(`${label}: index-changed`, changes.length > 0 ? `${String(changes.length)} sent: runs changed since the snapshot` : 'not sent')
  return { elapsedMs: elapsed, changes: changes.length }
}

async function warm(ctx: CheckContext): Promise<void> {
  // The app started on the profile `seedWarmProfile` filled: a relaunch. Its launch scan ran
  // before the readout could mark it, so the readout reloads below; this is what you see first.
  await ctx.step('the relaunch shows the saved sources at once', async () => {
    const paint = await ctx.msFromLaunchToMark('runs:first-paint')
    if (paint !== null) ctx.timing('relaunch: process start to first paint', paint)
    // `run` opened the readouts; go to Sources, where the saved sources show.
    await ctx.page.evaluate("window.location.hash = '#/sources'")
    await ctx.page.getByText('Claude Code').first().waitFor({ timeout: 10_000 })
    await ctx.screenshot('relaunch-sources')
    // Let that launch's rescan end, so the next one waits on no reader.
    await sleep(5000)
  })
  await ctx.step('relaunch the reader with the readout open', async () => {
    await ctx.page.reload()
    await openReadouts(ctx, 'scan-readout')
  })
  const stream = new Stream(ctx)

  await ctx.step('the index loads from the snapshot', async () => {
    const loaded = await stream.until('snapshot-loaded', () => stream.note('snapshot-loaded'))
    if (loaded.detail['state'] !== 'loaded') throw new Error(`The snapshot did not load: ${str(loaded.detail['state'])}`)
    reportSnapshotLoaded(ctx, loaded)
  })

  await ctx.step('the launch rescan reads what changed since the cold scan', () => launchRescan(ctx, stream, 'launch rescan'))

  // Your agents write logs all day, so a snapshot minutes old is already behind. A second
  // launch right after the first is as close to "nothing new" as live logs allow.
  const second = await ctx.step('relaunch again at once', async () => {
    await stream.until('snapshot written', () => stream.note('snapshot-saved') ?? stream.note('scan-settled'))
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor()
    const next = new Stream(ctx)
    const loaded = await next.until('snapshot-loaded', () => next.note('snapshot-loaded'))
    if (loaded.detail['state'] !== 'loaded') throw new Error(`The snapshot did not load: ${str(loaded.detail['state'])}`)
    reportSnapshotLoaded(ctx, loaded)
    return next
  })
  const quiet = await ctx.step('the second launch rescan finds nothing new but live sessions', () =>
    launchRescan(ctx, second, 'second launch rescan'),
  )

  await ctx.step('cancelScan stops a full rescan, and the index keeps what it finished', async () => {
    const stream = second
    const from = stream.events.length
    await ctx.page.getByTestId('rescan-full').click()
    const started = await stream.until('scan-started (full)', () => stream.of('scan-started', from)[0])
    const startIndex = stream.events.indexOf(started)
    // Let it read for a while, so it has runs to keep.
    await stream.until('runs indexed', () =>
      stream.of('scan-progress', startIndex).find((p) => isRecord(p.detail['progress']) && num(p.detail['progress']['runsIndexed']) >= 20),
    )
    await ctx.page.getByTestId('cancel-scan').click()
    const finished = await stream.until('scan-finished (cancelled)', () => stream.of('scan-finished', startIndex)[0])
    if (finished.detail['outcome'] !== 'cancelled') throw new Error(`The scan ended ${str(finished.detail['outcome'])}, not cancelled`)
    const clicked = (await marksFrom(ctx, 'runs:cancel-clicked', 0)).at(-1)
    const replied = (await marksFrom(ctx, 'runs:cancel-replied', 0)).at(-1)
    await stream.until('scan-settled', () => {
      const s = stream.note('scan-settled')
      return s?.detail['outcome'] === 'cancelled' ? s : undefined
    })
    const settled = stream.note('scan-settled')
    const stopMs = num(settled?.detail['stopMs'])
    const kept = num(settled?.detail['runs'])
    ctx.timing('cancel: reader stopped reading (cancel received to scan let go)', stopMs)
    if (clicked !== undefined && replied !== undefined) ctx.timing('cancel: click to reply in the page', replied.at - clicked.at)
    ctx.info('cancel: runs the index kept', String(kept))
    if (stopMs > 200) throw new Error(`The reader took ${String(stopMs)} ms to stop reading; the budget is 200 ms`)
    if (kept === 0) throw new Error('The index kept no runs after the cancel')
  })

  await ctx.step('screenshot', async () => {
    await ctx.screenshot('scan-warm')
  })

  // Checked last, so the cancel above runs whatever this says.
  await ctx.step('the launch rescan takes under 1 s', () => {
    if (quiet.elapsedMs >= 1000) {
      const why = quiet.changes > 0 ? `; ${String(quiet.changes)} index-changed sent, as live sessions grew` : ''
      throw new Error(`the second launch rescan took ${secs(quiet.elapsedMs)}${why}`)
    }
    return Promise.resolve()
  })
}

export default defineCheck({
  description: 'Scan the three WSL sources in the reader: --cold, a full scan in a fresh profile; --warm, the index from the snapshot, a launch rescan and a cancel. Add --corpus to --cold to assert the 10,000-run time and memory targets.',
  flags: ['--cold', '--warm', '--corpus'],
  prepare(profile, args) {
    if (args.includes('--corpus')) {
      prepareCorpusProfile(profile, args)
      putSourcesBack = holdSources(join(profile, 'config', SOURCES_CONFIG))
    } else seedWarmProfile(profile, args)
  },
  async run(ctx) {
    const mode = ctx.args.includes('--warm') ? 'warm' : ctx.args.includes('--cold') ? 'cold' : null
    const corpus = ctx.args.includes('--corpus')
    if (mode === null || ctx.args.length !== (corpus ? 2 : 1) || (corpus && mode !== 'cold')) {
      throw new Error('Pass --cold --corpus for the fictional target check, or exactly one of --cold or --warm')
    }
    let roots: Readonly<Record<Runner, string>> | null = null
    if (!corpus) {
      const place = await ctx.step('find the WSL sources', () => Promise.resolve(wslPlace()))
      ctx.info('distro', place.distro)
      ctx.info('sources', RUNNERS.map((r) => `~/${ROOT_OF[r].replace('\\', '/')}`).join(', '))
      roots = rootsOf(place)
    } else {
      ctx.info('data', '10,000-run fictional corpus')
    }
    await ctx.step('the reader readout is up', async () => {
      // The readout is on the readouts route, not the Sources screen; a reload keeps it.
      await openReadouts(ctx, 'scan-readout')
    })
    if (mode === 'cold') await cold(ctx, roots, corpus)
    else await warm(ctx)
  },
})
