// `index-api`: `getIndexView` through the reader client in the built app, for each
// range, a valid brush and each source filter. It drives the index readout on `#/readouts`.
//
//   node scripts/app-check.mjs scan --cold --timeout 300      once, to leave your profile
//   node scripts/app-check.mjs index-api --timeout 120        your logs, from that profile
//   node scripts/app-check.mjs index-api --corpus --timeout 300   the 10,000-run corpus
//
// Per case: the reader's reply time at p50 and p95 over 20 requests that each miss the cache,
// one that hits it, the reply's size as JSON, runs, visible runs, projects and strip days, and
// the est. $ sum's kind, N and whether it holds dollars (never the figure). A range with tokens
// must not sum to unmeasured, and a partial sum must count its visible runs.
// Then the label with the most runs is hidden and the totals must drop by exactly its runs;
// then a brush outside the range and an unknown time zone must each be `invalid-request`.
//
// Your labels are machine names, so it prints counts only, never a label.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, noUnreachableWsl, num, openReadouts, seedWarmProfile, sleep, SNAPSHOT, str, Stream } from '../app-check-m1/scan.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Manifest } from './corpus.ts'
import { MANIFEST } from './corpus.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const TIMES = 20
const INDEX_BUDGET_MS = 250
const SOURCE_FILTER_BUDGET_MS = 180
const RANGES = ['24h', '7d', '30d', 'all'] as const

function localParts(ms: number, timeZone: string): { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number; readonly second: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(ms)
  const value = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value)
  return { year: value('year'), month: value('month'), day: value('day'), hour: value('hour'), minute: value('minute'), second: value('second') }
}

/**
 * The start of the local day `days` from the one holding `ms`, as the reader finds it. A date
 * the zone skipped has no start (Apia, 30 Dec 2011), so this moves on the same way to one that does.
 */
function dayBoundary(ms: number, days: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  const targetWall = Date.UTC(p.year, p.month - 1, p.day + days)
  const start = dayStart(targetWall, timeZone)
  const got = localParts(start, timeZone)
  if (days === 0 || Date.UTC(got.year, got.month - 1, got.day) === targetWall) return start
  return dayStart(targetWall + Math.sign(days) * 86_400_000, timeZone)
}

/** The first instant of the local date whose UTC midnight is `targetWall`, including DST offsets. */
function dayStart(targetWall: number, timeZone: string): number {
  const dayOf = (at: number): number => {
    const local = localParts(at, timeZone)
    return Date.UTC(local.year, local.month - 1, local.day)
  }
  let start = Infinity
  for (const probe of [targetWall - 16 * 3_600_000, targetWall + 16 * 3_600_000]) {
    const local = localParts(probe, timeZone)
    const offset = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - Math.floor(probe / 1000) * 1000
    const candidate = targetWall - offset
    const atCandidate = localParts(candidate, timeZone)
    if (Date.UTC(atCandidate.year, atCandidate.month - 1, atCandidate.day, atCandidate.hour, atCandidate.minute, atCandidate.second) === targetWall) {
      start = Math.min(start, candidate)
    }
  }
  if (start === Infinity || dayOf(start - 1000) >= targetWall) {
    let low = Math.floor((targetWall - 26 * 3_600_000) / 1000)
    let high = start === Infinity ? Math.ceil((targetWall + 26 * 3_600_000) / 1000) : start / 1000
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2)
      if (dayOf(mid * 1000) >= targetWall) high = mid
      else low = mid
    }
    start = high * 1000
  }
  return start
}

function rangeWindow(range: typeof RANGES[number], asOf: number, timeZone: string, earliest: number | null, latest: number | null): { readonly start: number; readonly end: number } {
  if (range === '24h') return { start: asOf - 86_400_000, end: asOf + 1 }
  if (range === 'all') {
    const firstDay = earliest === null ? dayBoundary(asOf, 0, timeZone) : Math.min(dayBoundary(asOf, 0, timeZone), dayBoundary(earliest, 0, timeZone))
    return { start: firstDay, end: dayBoundary(latest !== null && latest > asOf ? latest : asOf, 1, timeZone) }
  }
  return { start: dayBoundary(asOf, -(range === '7d' ? 6 : 29), timeZone), end: dayBoundary(asOf, 1, timeZone) }
}

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--corpus')) prepareCorpusProfile(profile, [])
  else seedWarmProfile(profile, ['--warm'])
}

const quantile = (xs: readonly number[], q: number): number => {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
}

/** Rejects a timing batch if any uncached reader call failed or lacked a real elapsed time. */
export function assertTimedReplies(marks: readonly Mark[], expected: number): void {
  const built = marks.filter((m) => m.detail['cached'] !== true)
  if (built.length !== expected) throw new Error(`Expected ${String(expected)} uncached replies, received ${String(built.length)}`)
  const failed = built.find((m) => m.detail['ok'] !== true)
  if (failed !== undefined) throw new Error(`A reply failed: ${JSON.stringify(failed.detail['error'])}`)
  const untimed = built.find((m) => typeof m.detail['elapsed'] !== 'number' || !Number.isFinite(m.detail['elapsed']))
  if (untimed !== undefined) throw new Error('An uncached reply had no finite reader timing')
}

/** What a reply reports; its cached repeat answers the same request, so all of it must agree. */
const REPLY_FIGURES = ['asOf', 'runs', 'visibleRuns', 'projects', 'days', 'dailyDates', 'dailyTotal', 'dailyVisible', 'brushRange', 'visibleTokens', 'costEstimate', 'groups', 'fadedByLabel', 'bytes'] as const

/** A cached repeat is displayed as evidence too, so it must be a finite reply equal to the one it repeats. */
export function assertCachedReply(marks: readonly Mark[]): void {
  const cached = marks.find((m) => m.detail['cached'] === true)
  if (cached === undefined || cached.detail['ok'] !== true) throw new Error('The cached repeat failed')
  if (typeof cached.detail['elapsed'] !== 'number' || !Number.isFinite(cached.detail['elapsed'])) {
    throw new Error('The cached repeat had no finite reader timing')
  }
  const repeated = marks.filter((m) => m.detail['cached'] !== true).at(-1)
  const off = REPLY_FIGURES.filter((key) => JSON.stringify(cached.detail[key]) !== JSON.stringify(repeated?.detail[key]))
  if (off.length > 0) throw new Error(`The cached repeat differs from the reply it repeats: ${off.join(', ')}`)
}

/** Validates one named runner batch so failures identify the workload that lost evidence. */
export function assertIndexReplyBatch(step: string, marks: readonly Mark[], expected: number, requireCached: boolean): void {
  try {
    assertTimedReplies(marks, expected)
    if (requireCached) assertCachedReply(marks)
  } catch (error) {
    throw new Error(`${step}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Ensures a successful reply covers all corpus runs and source groups for its range. */
export function assertRangeCoverage(
  manifest: Manifest,
  rows: readonly Record<string, unknown>[],
  detail: Readonly<Record<string, unknown>>,
  range: typeof RANGES[number],
  asOf: number,
  timeZone: string,
): void {
  if (detail['ok'] !== true) throw new Error(`The ${range} range request failed`)
  const runs = num(detail['runs'])
  const visible = num(detail['visibleRuns'])
  if (range === 'all' && runs !== manifest.runs) throw new Error(`The all range holds ${String(runs)} runs; corpus has ${String(manifest.runs)}`)
  if (range !== 'all' && visible <= 0) throw new Error(`The ${range} range is empty`)
  const starts = rows.map((row) => num(row['startedAt'])).filter(Number.isFinite)
  const earliest = starts.length === 0 ? null : Math.min(...starts)
  const latest = starts.length === 0 ? null : Math.max(...starts)
  const window = rangeWindow(range, asOf, timeZone, earliest, latest)
  const expected = new Map<string, number>()
  for (const row of rows) {
    const startedAt = num(row['startedAt'])
    if (startedAt < window.start || startedAt >= window.end) continue
    const source = str(row['sourceLabel'])
    expected.set(source, (expected.get(source) ?? 0) + 1)
  }
  const groups = groupsOf({ name: 'coverage', detail } as Mark)
  const actual = new Map(groups.map((group) => [group.label, group.runCount]))
  const expectedRuns = [...expected.values()].reduce((sum, count) => sum + count, 0)
  if (runs !== expectedRuns || visible !== expectedRuns) {
    throw new Error(`The ${range} range reports ${String(runs)} runs and ${String(visible)} visible; corpus expects ${String(expectedRuns)}`)
  }
  const labels = [...new Set([...expected.keys(), ...actual.keys()])]
  for (const label of labels) if ((expected.get(label) ?? 0) !== (actual.get(label) ?? 0)) throw new Error(`Source group counts do not match the corpus (${String(labels.length)} groups)`)
  const future = Array.isArray(detail['dailyDates']) ? detail['dailyDates'].filter((date): date is number => typeof date === 'number' && date > asOf) : []
  if (future.length > 0) throw new Error('The index contains future daily starts')
}

/** Checks that the generated corpus was indexed completely before its latency results count. */
export function assertCorpusMatches(manifest: Manifest, rows: readonly Record<string, unknown>[]): void {
  if (rows.length !== manifest.runs) throw new Error(`The corpus wrote ${String(manifest.runs)} runs; the index holds ${String(rows.length)}`)
  const expected = new Map<string, number>()
  for (const root of manifest.roots) expected.set(root.source, (expected.get(root.source) ?? 0) + root.runs)
  const actual = new Map<string, number>()
  for (const row of rows) {
    const label = str(row['sourceLabel'])
    actual.set(label, (actual.get(label) ?? 0) + 1)
  }
  const labels = [...new Set([...expected.keys(), ...actual.keys()])].sort()
  const different = labels.filter((label) => (expected.get(label) ?? 0) !== (actual.get(label) ?? 0))
  if (different.length > 0) {
    throw new Error(`Corpus runs by label differ: ${different.map((label) => `${label} wrote ${String(expected.get(label) ?? 0)}, indexed ${String(actual.get(label) ?? 0)}`).join('; ')}`)
  }
  const transcripts = rows.reduce((sum, row) => sum + (Array.isArray(row['fileFingerprints']) ? row['fileFingerprints'].length : 0), 0)
  if (transcripts !== manifest.transcripts) throw new Error(`The corpus wrote ${String(manifest.transcripts)} transcripts; the index tracks ${String(transcripts)}`)
}

/** A first-day brush remains valid when the corpus has only one represented date. */
export function brushForFirstDay(dates: readonly number[], asOf: number): { readonly start: number; readonly end: number } | null {
  const start = dates[0]
  if (start === undefined || !Number.isFinite(start)) return null
  const day = new Date(start)
  const endOfDay = dates[1] ?? new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime()
  const end = Math.min(endOfDay, asOf)
  return end > start ? { start, end } : null
}

/** A successful brush must keep every corpus run that falls inside its half-open span. */
export function assertBrushCoverage(rows: readonly Record<string, unknown>[], detail: Readonly<Record<string, unknown>>, brush: { readonly start: number; readonly end: number }): void {
  if (detail['ok'] !== true || detail['brushRange'] === null) throw new Error('The valid brush was not applied')
  const expected = rows.filter((row) => {
    const startedAt = num(row['startedAt'])
    return startedAt >= brush.start && startedAt < brush.end
  }).length
  if (num(detail['visibleRuns']) !== expected) {
    throw new Error(`The brush shows ${String(num(detail['visibleRuns']))} runs; corpus expects ${String(expected)}`)
  }
}

/** The brush covers the first strip day up to now, so it must show every run the strip counts there by now. */
export function assertBrushFillsFirstDay(rows: readonly Record<string, unknown>[], all: Readonly<Record<string, unknown>>, detail: Readonly<Record<string, unknown>>, now: number): void {
  const dates = Array.isArray(all['dailyDates']) ? all['dailyDates'] : []
  const onDay = num(Array.isArray(all['dailyVisible']) ? all['dailyVisible'][0] : undefined)
  const dayEnd = typeof dates[1] === 'number' ? dates[1] : Infinity
  const later = rows.filter((row) => num(row['startedAt']) >= now && num(row['startedAt']) < dayEnd).length
  if (num(detail['visibleRuns']) !== onDay - later) {
    throw new Error(`The brush shows ${String(num(detail['visibleRuns']))} runs; the strip counts ${String(onDay - later)} on its first day`)
  }
}

/** Hiding one label must fade exactly its runs in every timed reply. */
export function assertSourceFilterCoverage(shown: Readonly<Record<string, unknown>>, detail: Readonly<Record<string, unknown>>, runCount: number): void {
  const expected = num(shown['visibleRuns']) - runCount
  if (num(detail['runs']) !== num(shown['runs']) || num(detail['visibleRuns']) !== expected) {
    throw new Error(`The filter reports ${String(num(detail['runs']))} runs and ${String(num(detail['visibleRuns']))} visible; expected ${String(num(shown['runs']))} and ${String(expected)}`)
  }
}

async function fill(ctx: CheckContext, fields: Readonly<Record<string, string>>): Promise<void> {
  for (const [id, value] of Object.entries(fields)) await ctx.page.getByTestId(id).fill(value)
}

/** Clicks the readout's button and waits for `times + 1` replies. */
async function ask(ctx: CheckContext, fields: Readonly<Record<string, string>>, times: number): Promise<Mark[]> {
  await fill(ctx, { 'index-hidden': '', 'index-brush': '', 'index-zone': '', ...fields, 'index-times': String(times) })
  const from = (await marksFrom(ctx, 'runs:index-reply', 0)).length
  await ctx.page.getByTestId('index-run').click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, 'runs:index-reply', from)
    if (marks.length >= times + 1) return marks
    if (Date.now() > deadline) throw new Error(`${String(marks.length)} of ${String(times + 1)} getIndexView replies came`)
    await sleep(200)
  }
}

/** The est. $ sum as kind, N and whether dollars are there; never the dollar figure. */
function costLineOf(d: Readonly<Record<string, unknown>>): string {
  const priced = d['costPricedRuns']
  const total = d['costTotalRuns']
  const counts = typeof priced === 'number' && typeof total === 'number' ? `; N ${String(total - priced)} unpriced of ${String(total)} runs` : ''
  return `kind ${str(d['cost'])}${counts}; dollars ${d['costDollars'] === true ? 'present' : 'absent'}`
}

/** Why a WSL reader was unreachable, as a kind; its text can hold paths, so it is never printed. */
const WHY_KINDS: readonly (readonly [RegExp, string])[] = [
  [/printed nothing for/, 'idle'],
  [/^the reader exited/, 'exited'],
  [/its index could not be read/, 'index-unread'],
  [/its index is not a snapshot/, 'not-a-snapshot'],
  [/could not start|never started/, 'not-started'],
  [/task stopped/, 'task-stopped'],
]

/** Error names and codes in a `why`: WSL's own (`Wsl/Service/E_UNEXPECTED`, `0x8000ffff`) and Node's (`EACCES`), named one by one so no other capital word gets through. */
const CODES = /\b(?:Wsl\/[\w/]+|E_[A-Z_]+|0x[0-9a-fA-F]{8}|EACCES|EPERM|ENOENT|ENOTDIR|EISDIR|EBUSY|EMFILE|ENFILE|EIO|ETIMEDOUT|ECONNRESET|EPIPE|UtilAcceptVsock|exited -?\d+|exited null)\b/g

/** A `wsl-scanned` note as its outcome, counts, times and the kind of its `why`. */
function wslNoteLine(d: Readonly<Record<string, unknown>>): string {
  const why = str(d['why'])
  const exited = /^the reader exited (-?\d+|null): ([\s\S]*)$/.exec(why)
  const codes = [...new Set(why.match(CODES) ?? []), ...(exited === null ? [] : [`stderr ${String(exited[2]?.trim().length ?? 0)} chars`])].join(' ')
  const kind = why === '' ? '' : `; why: ${WHY_KINDS.find(([re]) => re.test(why))?.[1] ?? `other (${String(why.length)} chars)`}${codes === '' ? '' : ` [${codes}]`}`
  return `${str(d['outcome'])}: ${String(num(d['runs']))} runs, ${String(num(d['filesRead']))} files read, ${String(num(d['ms']))} ms in all, ${String(num(d['scanMs']))} ms scanning${kind}`
}

interface Group { readonly label: string; readonly runCount: number; readonly enabled: boolean }
const groupsOf = (m: Mark): Group[] =>
  Array.isArray(m.detail['groups'])
    ? m.detail['groups'].filter(isRecord).map((g) => ({ label: str(g['label']), runCount: num(g['runCount']), enabled: g['enabled'] === true }))
    : []

export async function runIndexApi(ctx: CheckContext): Promise<void> {
  const corpus = ctx.args.includes('--corpus')
  ctx.info('data', corpus ? 'the 10,000-run corpus, written into the profile' : 'your logs, from the profile the last scan --cold left')

  await openReadouts(ctx, 'index-readout')
  await ctx.step('the launch scan finishes on the readouts route', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const stream = new Stream(ctx)
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
    for (const n of stream.notes) if (n.detail['kind'] === 'wsl-scanned') ctx.info('WSL reader', wslNoteLine(n.detail))
    const kinds = new Map<string, number>()
    for (const p of stream.of('scan-problem')) {
      const problem = isRecord(p.detail['report']) && isRecord(p.detail['report']['problem']) ? p.detail['report']['problem'] : {}
      const kind = `${str(problem['kind'])}${typeof problem['reason'] === 'string' ? ` ${problem['reason']}` : ''}`
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    }
    if (kinds.size > 0) ctx.info('launch scan problems', [...kinds].map(([k, n]) => `${k}: ${String(n)}`).join(', '))
    await noUnreachableWsl(ctx)
  })

  let corpusRows: Record<string, unknown>[] = []
  let corpusManifest: Manifest | null = null
  if (corpus) {
    await ctx.step('the corpus is indexed completely before timing it', async () => {
      const manifest = JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8')) as Manifest
      const raw: unknown = JSON.parse(readFileSync(join(ctx.profile, 'data', SNAPSHOT), 'utf8'))
      const rows = isRecord(raw) && Array.isArray(raw['entries']) ? raw['entries'].filter(isRecord) : []
      assertCorpusMatches(manifest, rows)
      corpusRows = rows
      corpusManifest = manifest
      ctx.info('corpus index', `${String(rows.length)} runs and ${String(manifest.transcripts)} transcripts match the generated corpus`)
    })
  }

  const rawSnapshot: unknown = JSON.parse(readFileSync(join(ctx.profile, 'data', SNAPSHOT), 'utf8'))
  const indexedRows = isRecord(rawSnapshot) && Array.isArray(rawSnapshot['entries']) ? rawSnapshot['entries'].filter(isRecord) : []

  const byRange = new Map<string, Mark>()
  for (const range of RANGES) {
    await ctx.step(`getIndexView ${range}: ${String(TIMES)} requests and a cached one`, async () => {
      const marks = await ask(ctx, { 'index-range': range }, TIMES)
      assertIndexReplyBatch(`getIndexView ${range}`, marks, TIMES, true)
      if (corpus) {
        if (corpusManifest === null) throw new Error('The corpus manifest was not checked')
        const timeZone = await ctx.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
        for (const mark of marks) {
          assertRangeCoverage(corpusManifest, corpusRows, mark.detail, range, num(mark.detail['asOf']), timeZone)
        }
      }
      const built = marks.filter((m) => m.detail['cached'] !== true)
      const reader = built.map((m) => num(m.detail['elapsed']))
      const page = built.map((m) => num(m.detail['wallMs']))
      const cached = marks.find((m) => m.detail['cached'] === true)
      const last = built.at(-1)
      if (last === undefined || cached === undefined) throw new Error('No replies')
      byRange.set(range, last)
      const d = last.detail
      ctx.info(
        `${range} reply`,
        `reader p50 ${quantile(reader, 0.5).toFixed(0)} ms, p95 ${quantile(reader, 0.95).toFixed(0)} ms; page p50 ${quantile(page, 0.5).toFixed(0)} ms, p95 ${quantile(page, 0.95).toFixed(0)} ms; cached ${num(cached.detail['elapsed']).toFixed(0)} ms`,
      )
      if (quantile(reader, 0.95) > INDEX_BUDGET_MS) throw new Error(`getIndexView ${range} p95 exceeds ${String(INDEX_BUDGET_MS)} ms`)
      ctx.info(
        `${range} figures`,
        `${(num(d['bytes']) / 1000).toFixed(0)} KB, ${String(num(d['runs']))} runs, ${String(num(d['visibleRuns']))} visible, ${String(num(d['projects']))} projects, ${String(num(d['days']))} days`,
      )
      ctx.info(`${range} est. $`, costLineOf(d))
    })
  }

  await ctx.step('a valid all-range brush stays inside the 250 ms budget', async () => {
    const all = byRange.get('all')
    const dates = all?.detail['dailyDates']
    const now = Date.now()
    const brush = Array.isArray(dates) ? brushForFirstDay(dates.filter((d): d is number => typeof d === 'number'), now) : null
    if (all === undefined || brush === null) throw new Error('The all-range reply has no valid represented day for a brush')
    const brushText = `${String(brush.start)},${String(brush.end)}`
    const marks = await ask(ctx, { 'index-range': 'all', 'index-brush': brushText }, TIMES)
    assertIndexReplyBatch('all range brush', marks, TIMES, true)
    const built = marks.filter((m) => m.detail['cached'] !== true)
    const reader = built.map((m) => num(m.detail['elapsed']))
    const p95 = quantile(reader, 0.95)
    for (const mark of marks) {
      assertBrushCoverage(indexedRows, mark.detail, brush)
      assertBrushFillsFirstDay(indexedRows, all.detail, mark.detail, now)
    }
    ctx.info('all brush reply', `reader p50 ${quantile(reader, 0.5).toFixed(0)} ms, p95 ${p95.toFixed(0)} ms; ${String(num(built.at(-1)?.detail['visibleRuns']))} visible runs`)
    if (p95 > INDEX_BUDGET_MS) throw new Error(`getIndexView all with brush p95 exceeds ${String(INDEX_BUDGET_MS)} ms`)
  })

  await ctx.step('hiding the label with the most runs fades exactly its runs', async () => {
    const shown = byRange.get('all')
    if (shown === undefined) throw new Error('No all-range reply')
    const groups = groupsOf(shown).sort((a, b) => b.runCount - a.runCount)
    const target = groups[0]
    if (target === undefined || target.runCount === 0) throw new Error('No label holds runs')
    const marks = await ask(ctx, { 'index-range': 'all', 'index-hidden': target.label }, 1)
    assertIndexReplyBatch('hidden label', marks, 1, true)
    const [hidden] = marks
    if (hidden === undefined) throw new Error('No reply')
    const s = shown.detail
    const h = hidden.detail
    const faded = isRecord(h['fadedByLabel']) ? h['fadedByLabel'] : {}
    const fadedOthers = Object.entries(faded).filter(([label]) => label !== target.label)
    const checks: [string, boolean][] = [
      ['totalRuns unchanged', num(h['runs']) === num(s['runs'])],
      ['visibleRuns drop by its runs', num(h['visibleRuns']) === num(s['visibleRuns']) - target.runCount],
      ['strip visible drops by its runs', num(h['stripVisible']) === num(s['stripVisible']) - target.runCount],
      ['every one of its runs is faded', num(faded[target.label]) === target.runCount],
      ['no other label is faded', fadedOthers.length === 0],
      ['its group says disabled', groupsOf(hidden).find((g) => g.label === target.label)?.enabled === false],
      ['visible tokens drop', num(h['visibleTokens']) < num(s['visibleTokens']) || target.runCount === num(s['runs'])],
    ]
    const off = checks.filter(([, ok]) => !ok).map(([what]) => what)
    if (off.length > 0) throw new Error(`Hiding a label: ${off.join('; ')}`)
    ctx.info('hidden label', `label 1 of ${String(groups.length)} by runs: ${String(target.runCount)} of ${String(num(s['runs']))} runs faded; visible ${String(num(s['visibleRuns']))} to ${String(num(h['visibleRuns']))}`)
  })

  await ctx.step('every source filter stays inside the 180 ms fade budget', async () => {
    const shown = byRange.get('all')
    if (shown === undefined) throw new Error('No all-range reply')
    const groups = groupsOf(shown)
    for (const [i, group] of groups.entries()) {
      const marks = await ask(ctx, { 'index-range': 'all', 'index-hidden': group.label }, TIMES)
      assertIndexReplyBatch(`source filter ${String(i + 1)}`, marks, TIMES, true)
      for (const mark of marks) assertSourceFilterCoverage(shown.detail, mark.detail, group.runCount)
      const built = marks.filter((m) => m.detail['cached'] !== true)
      const elapsed = built.map((m) => num(m.detail['elapsed']))
      const p95 = quantile(elapsed, 0.95)
      ctx.info(`source filter ${String(i + 1)} of ${String(groups.length)}`, `reader p50 ${quantile(elapsed, 0.5).toFixed(0)} ms, p95 ${p95.toFixed(0)} ms; ${String(num(built.at(-1)?.detail['visibleRuns']))} visible runs`)
      if (p95 > SOURCE_FILTER_BUDGET_MS) throw new Error(`Source filter ${String(i + 1)} p95 exceeds ${String(SOURCE_FILTER_BUDGET_MS)} ms`)
    }
  })

  await ctx.step('a brush outside the range and an unknown time zone are invalid requests', async () => {
    const [brush] = await ask(ctx, { 'index-range': '30d', 'index-brush': '1,2' }, 1)
    const [zone] = await ask(ctx, { 'index-range': '30d', 'index-zone': 'Mars/Olympus_Mons' }, 1)
    for (const [what, m, field] of [['brush', brush, 'brush'], ['time zone', zone, 'timeZone']] as const) {
      const error = m?.detail['error']
      if (!isRecord(error) || error['kind'] !== 'invalid-request' || error['field'] !== field) {
        throw new Error(`The ${what} came back ${JSON.stringify(error ?? m?.detail ?? null)}`)
      }
    }
    ctx.info('refused', 'brush: invalid-request (brush); time zone: invalid-request (timeZone)')
  })

  await ctx.step('no range with tokens sums to unmeasured, and N in (N unpriced) counts runs', async () => {
    const off: string[] = []
    for (const range of RANGES) {
      const d = byRange.get(range)?.detail
      if (d === undefined) continue
      if (d['cost'] === 'unmeasured' && num(d['visibleTokens']) > 0) off.push(`${range} reads unmeasured over ${String(num(d['visibleTokens']))} tokens`)
      if (d['costTotalRuns'] !== null && d['costTotalRuns'] !== undefined && num(d['costTotalRuns']) !== num(d['visibleRuns'])) {
        off.push(`${range} counts ${String(num(d['costTotalRuns']))} in its total, not its ${String(num(d['visibleRuns']))} visible runs`)
      }
    }
    if (off.length > 0) throw new Error(off.join('; '))
    ctx.info('est. $ sums', `${String(RANGES.length)} ranges: none unmeasured over tokens; every partial total counts its visible runs`)
  })

  await ctx.step('screenshot', async () => {
    await ctx.screenshot(corpus ? 'index-api-corpus' : 'index-api')
  })
}

export default defineCheck({
  description: 'getIndexView through the reader client for each range, a brush and every source filter, with 250 ms and 180 ms budget guards. --corpus uses the 10,000-run corpus.',
  flags: ['--corpus'],
  prepare,
  run: runIndexApi,
})
