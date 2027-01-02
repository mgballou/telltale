/// <reference lib="dom" />
// `strip`: the day strip draws real runs per local day with a brush, and the range tabs
// change the runs shown.
//
//   node scripts/app-check.mjs scan --cold --timeout 300             once, to leave your profile
//   node scripts/app-check.mjs strip --timeout 300                   your logs, from that profile
//   node scripts/app-check.mjs strip --spec-dataset --timeout 300    the 1,070-run spec dataset, a first scan
//
// Per range it prints the days drawn, checks each day's count three ways (the strip's `data-state`,
// the dots read back from a screenshot, and a `getIndexView` call through the readout with the
// same `asOf`), and prints the caption's date format, not its dates. Per range it also checks the
// rail against that reply: the `EST. $ · <RANGE>` heading, est. $ and tokens. It drags the
// brush to the busiest three days with the mouse, checks the galaxy and the rail narrow to them and
// that the drag itself asked for nothing, nudges the handles with Left and Right, resets them with
// Home, and checks the range tabs dim on Record, Compare and Sources. Last, it asks `getIndexView`
// with the same brush and checks the strip, the galaxy and the rail's figures against it.
//
// It prints counts, indices and formats only: no dates, titles or labels, and dollar figures only
// for a corpus (for your logs, the cost's kind).

import { join } from 'node:path'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, noUnreachableWsl, num, openReadouts, seedWarmProfile, sleep } from '../app-check-m1/scan.ts'
import { costText, TOKENS_UNMEASURED, tokensText } from '../../apps/runs/src/lib/usage-format.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const DOTS_MAX = 12
const isCorpus = (args: readonly string[]): boolean => args.includes('--corpus') || args.includes('--spec-dataset')

function prepare(profile: string, args: readonly string[]): void {
  if (isCorpus(args)) prepareCorpusProfile(profile, args)
  else seedWarmProfile(profile, ['--warm'])
}

interface Span {
  readonly first: number
  readonly last: number
}

interface StripColumn {
  readonly date: number
  readonly total: number
  readonly visible: number
  readonly dots: number
}

interface StripState {
  readonly width: number
  readonly height: number
  readonly range: string | null
  readonly indexVersion: number
  readonly asOf: number
  readonly days: number
  readonly per: number
  readonly maxCount: number
  readonly columns: readonly StripColumn[]
  readonly brush: Span | null
  readonly committed: Span | null
  readonly brushRange: { readonly start: number; readonly end: number } | null
  readonly geometry: { readonly plotLeft: number; readonly cellWidth: number; readonly frameTop: number; readonly frameBottom: number; readonly dotBase: number; readonly dotStep: number }
  readonly dragging: boolean
  readonly dimmed: number
  readonly ticks: number
}

interface FieldState {
  readonly dots: number
  readonly expected: number
  readonly visibleExpected: number
}

interface Slider {
  readonly role: string
  readonly label: string
  readonly now: number
  readonly max: number
}

/** The rail's usage block as the window shows it. Its dollar figure is printed only for a corpus. */
interface RailFigures {
  readonly header: string
  readonly cost: string
  readonly note: string | null
  readonly tokens: string
  /** `loading`, `empty`, or how the cost reads: `priced`, `partial` or `none` (`CostText.kind`). */
  readonly state: string
}

interface Screen {
  readonly screen: string
  readonly hash: string
  readonly scanning: boolean
  readonly strip: StripState | null
  readonly caption: string
  readonly field: FieldState | null
  readonly rail: RailFigures
  readonly rangeActive: string
  readonly selectedTab: string
  readonly disabledTabs: number
  readonly start: Slider | null
  readonly end: Slider | null
  readonly tooltip: string
  readonly focused: string
}

function readScreen(): Screen {
  const shell = document.querySelector<HTMLElement>('[data-testid="app-shell"]')
  const index = document.querySelector<HTMLElement>('[data-testid="screen-index"]')
  const strip = document.querySelector<HTMLElement>('[data-testid="time-strip"]')?.dataset['state']
  const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')?.dataset['state']
  const rail = document.querySelector('[data-testid="index-rail"]')
  const railText = (id: string): string => rail?.querySelector(`[data-testid="${id}"]`)?.textContent ?? ''
  const note = rail?.querySelector('[data-testid="rail-cost-note"]') ?? null
  const slider = (id: string): Slider | null => {
    const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    if (el === null) return null
    return { role: el.getAttribute('role') ?? '', label: el.getAttribute('aria-label') ?? '', now: Number(el.getAttribute('aria-valuenow')), max: Number(el.getAttribute('aria-valuemax')) }
  }
  const range = document.querySelector<HTMLElement>('[data-testid="topbar-range"]')
  return {
    screen: shell?.dataset['screen'] ?? '',
    hash: window.location.hash,
    scanning: index?.dataset['scanning'] === 'true',
    strip: strip === undefined ? null : (JSON.parse(strip) as StripState),
    caption: document.querySelector('[data-testid="strip-caption"]')?.textContent ?? '',
    field: field === undefined ? null : (JSON.parse(field) as FieldState),
    rail: {
      header: rail?.querySelector('[data-testid="rail-usage"] h3')?.textContent ?? '',
      cost: railText('rail-cost'),
      note: note === null ? null : (note.textContent ?? ''),
      tokens: railText('rail-tokens'),
      state: rail?.querySelector<HTMLElement>('[data-state]')?.dataset['state'] ?? '',
    },
    rangeActive: range?.dataset['active'] ?? '',
    selectedTab: range?.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? '',
    disabledTabs: range?.querySelectorAll('[role="tab"][data-disabled]').length ?? 0,
    start: slider('strip-handle-start'),
    end: slider('strip-handle-end'),
    tooltip: document.querySelector('[data-testid="strip-tooltip"]')?.textContent ?? '',
    focused: document.activeElement?.getAttribute('data-testid') ?? '',
  }
}

const screenNow = (ctx: CheckContext): Promise<Screen> => ctx.page.evaluate(readScreen)
const marks = (ctx: CheckContext, name: string): Promise<Mark[]> => marksFrom(ctx, name, 0)
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0)
const thousands = (n: number): string => n.toLocaleString('en-US')

async function until<T>(ctx: CheckContext, what: string, seconds: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const found = await probe()
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`No ${what} within ${String(seconds)} s`)
    await sleep(100)
  }
}

/** The Index at rest on `range`: no scan, the strip and the field drew the same view, and no new strip view for a second. */
async function settled(ctx: CheckContext, range: string, seconds: number, test: (s: Screen) => boolean = () => true): Promise<Screen> {
  let lastCount = -1
  let quietSince = Date.now()
  return until(ctx, `a settled ${range} strip`, seconds, async () => {
    const s = await screenNow(ctx)
    const count = (await marks(ctx, 'runs:strip-frame')).length + (await marks(ctx, 'runs:index-frame')).length
    if (count !== lastCount) {
      lastCount = count
      quietSince = Date.now()
    }
    const st = s.strip
    if (s.scanning || st === null || s.field === null || st.range !== range) return undefined
    if (s.field.expected !== sum(st.columns.map((c) => c.total))) return undefined
    if (Date.now() - quietSince < 1000 || !test(s)) return undefined
    await noUnreachableWsl(ctx)
    return s
  })
}

async function pickRange(ctx: CheckContext, label: string): Promise<void> {
  await ctx.page.getByTestId('topbar-range').getByRole('tab', { name: label, exact: true }).click()
}

/** `Oct 23 to Nov 21, 2026` → `Mmm D to Mmm D, YYYY`. */
function formatOf(caption: string): string {
  return caption
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, 'Mmm')
    .replace(/\b\d{4}\b/g, 'YYYY')
    .replace(/\b\d{1,2}\b/g, 'D')
}
const CAPTION_FORMATS = new Set(['Mmm D to Mmm D, YYYY', 'Mmm D, YYYY to Mmm D, YYYY', 'Mmm D, YYYY'])

/** The strip as the window shows it: a CDP screenshot of the strip's canvas box, decoded in the page. */
async function shootStrip(ctx: CheckContext, slot: string): Promise<{ readonly left: number; readonly top: number; readonly width: number; readonly height: number }> {
  const box = await ctx.page.evaluate(() => {
    const el = document.querySelector('[data-testid="strip-box"]')
    if (el === null) throw new Error('No strip box')
    const r = el.getBoundingClientRect()
    return { left: r.left, top: r.top, width: r.width, height: r.height }
  })
  const png = await ctx.page.screenshot({ type: 'png', clip: { x: box.left, y: box.top, width: box.width, height: box.height } })
  await ctx.page.evaluate(
    async ([b64, key, cssWidth]) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const off = new OffscreenCanvas(bitmap.width, bitmap.height)
      const g = off.getContext('2d')
      if (g === null) throw new Error('No offscreen 2D context')
      g.drawImage(bitmap, 0, 0)
      const shots = ((window as unknown as { __stripShots?: Record<string, { w: number; h: number; scale: number; data: Uint8ClampedArray }> }).__stripShots ??= {})
      shots[key] = { w: bitmap.width, h: bitmap.height, scale: bitmap.width / cssWidth, data: g.getImageData(0, 0, bitmap.width, bitmap.height).data }
    },
    [png.toString('base64'), slot, box.width] as const,
  )
  return box
}

interface ColumnRead {
  readonly slot: string
  readonly plotLeft: number
  readonly cellWidth: number
  readonly frameTop: number
  readonly dotBase: number
  readonly dotStep: number
  readonly days: number
  /** The handles' x, CSS px in the strip box: columns beside them are not read. */
  readonly handles: readonly number[]
}

/**
 * Each column's dot count, from its height in the shot: the highest pixel at the column's center
 * that differs from the frame's fill beside it, then `round((base - top) / step) + 1`. Null for a
 * column too near a handle to read.
 */
function readColumns(a: ColumnRead): (number | null)[] {
  const shot = (window as unknown as { __stripShots?: Record<string, { w: number; h: number; scale: number; data: Uint8ClampedArray }> }).__stripShots?.[a.slot]
  if (shot === undefined) return []
  const k = shot.scale
  const at = (x: number, y: number): [number, number, number] => {
    const i = (Math.round(y) * shot.w + Math.round(x)) * 4
    return [shot.data[i] ?? 0, shot.data[i + 1] ?? 0, shot.data[i + 2] ?? 0]
  }
  const out: (number | null)[] = []
  for (let c = 0; c < a.days; c += 1) {
    const cx = a.plotLeft + (c + 0.5) * a.cellWidth
    // The frame's fill beside the dots, clear of their 1.4 px radius and of the next column.
    const bg = cx + Math.min(3.5, a.cellWidth / 2 - 0.5)
    if (a.handles.some((h) => Math.abs(h - cx) < 6 || Math.abs(h - bg) < 5)) {
      out.push(null)
      continue
    }
    let top: number | null = null
    for (let py = Math.ceil((a.frameTop + 1.5) * k); py <= Math.floor((a.dotBase + 1.5) * k); py += 1) {
      const p = at(cx * k, py)
      const q = at(bg * k, py)
      if (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]) > 40) {
        top = py / k
        break
      }
    }
    out.push(top === null ? 0 : Math.round((a.dotBase - top - 1.2) / a.dotStep) + 1)
  }
  return out
}

/** Reads the strip's dots back from a screenshot and compares them with what it says it drew. */
async function checkPixels(ctx: CheckContext, st: StripState, slot: string): Promise<string> {
  const g = st.geometry
  if (st.maxCount === 0) return 'not read: an empty range draws "0 runs" across the columns'
  if (g.cellWidth < 8) return `not read (columns ${g.cellWidth.toFixed(1)} px wide, under 8)`
  await ctx.page.mouse.move(4, 4)
  await sleep(150)
  await shootStrip(ctx, slot)
  const first = st.brush?.first ?? 0
  const last = st.brush?.last ?? st.days - 1
  const handles = [g.plotLeft + first * g.cellWidth, g.plotLeft + (last + 1) * g.cellWidth]
  const read = await ctx.page.evaluate(readColumns, { slot, plotLeft: g.plotLeft, cellWidth: g.cellWidth, frameTop: g.frameTop, dotBase: g.dotBase, dotStep: g.dotStep, days: st.days, handles })
  let compared = 0
  const wrong: string[] = []
  for (const [i, n] of read.entries()) {
    if (n === null) continue
    compared += 1
    const want = st.columns[i]?.dots ?? -1
    if (n !== want) wrong.push(`day ${String(i)}: ${String(n)} dots read, ${String(want)} drawn`)
  }
  if (wrong.length > 0) throw new Error(`The screenshot disagrees with the strip: ${wrong.slice(0, 5).join('; ')}`)
  return `${String(compared)} of ${String(st.days)} columns read from a screenshot match (${String(st.days - compared)} beside a handle)`
}

interface ReadoutReply {
  readonly ok: boolean
  readonly errorKind: string
  readonly indexVersion: number
  readonly runs: number
  readonly visibleRuns: number
  readonly visibleTokens: number
  readonly dailyDates: readonly number[]
  readonly dailyTotal: readonly number[]
  readonly dailyVisible: readonly number[]
  /** The reply's own `visibleCostEstimate`, through JSON. */
  readonly cost: Record<string, unknown> | null
}

const RANGE_LABELS: Readonly<Record<string, string>> = { '24h': '24 HOURS', '7d': '7 DAYS', '30d': '30 DAYS', all: 'ALL TIME' }

/** What the rail should read for a reply, by the one formatter (as `app-check rail` works it out). */
function railWant(r: ReadoutReply, range: string): RailFigures {
  const header = `EST. $ · ${RANGE_LABELS[range] ?? '?'}`
  if (r.cost === null) return { header, cost: '?', note: null, tokens: '?', state: '?' }
  // LegendRail reads nothing visible as `$0.00` and `0 tok`.
  if (r.visibleRuns === 0) return { header, cost: '$0.00', note: null, tokens: tokensText(0), state: 'empty' }
  const text = costText(r.cost as unknown as Parameters<typeof costText>[0])
  return { header, cost: text.value, note: text.note === null ? null : `(${text.note})`, tokens: r.visibleTokens === 0 && r.cost['kind'] === 'unmeasured' ? TOKENS_UNMEASURED : tokensText(r.visibleTokens), state: text.kind }
}

/** The rail's fields that differ from `want`, by name only: a figure from your logs could be in either. */
function railDiff(rail: RailFigures, want: RailFigures): string[] {
  const out: string[] = []
  if (rail.header !== want.header) out.push(`the heading reads ${JSON.stringify(rail.header)}, not ${JSON.stringify(want.header)}`)
  if (rail.cost !== want.cost) out.push('est. $')
  if (rail.note !== want.note) out.push('the est. $ note')
  if (rail.tokens !== want.tokens) out.push('tokens')
  if (rail.state !== want.state) out.push(`the state (${rail.state}, not ${want.state})`)
  return out
}

/** The rail's figures for the log: the dollar figure for a corpus, its kind alone for your logs. */
const railLine = (rail: RailFigures, corpus: boolean): string =>
  `"${rail.header}" · ${corpus ? `${rail.cost}${rail.note === null ? '' : ` ${rail.note}`}` : `est. $ ${rail.state}`} · ${rail.tokens}`

/** One `getIndexView` call through the readout on `#/readouts`, with the Index's own `asOf`. */
async function askReadout(ctx: CheckContext, range: string, asOf: number, brush: { readonly start: number; readonly end: number } | null): Promise<ReadoutReply> {
  await openReadouts(ctx, 'index-readout')
  await ctx.page.getByTestId('index-range').fill(range)
  await ctx.page.getByTestId('index-asof').fill(String(asOf))
  await ctx.page.getByTestId('index-brush').fill(brush === null ? '' : `${String(brush.start)},${String(brush.end)}`)
  await ctx.page.getByTestId('index-hidden').fill('')
  await ctx.page.getByTestId('index-zone').fill('')
  await ctx.page.getByTestId('index-times').fill('1')
  const from = (await marks(ctx, 'runs:index-reply')).length
  await ctx.page.getByTestId('index-run').click()
  const m = await until(ctx, 'readout reply', 30, async () => (await marksFrom(ctx, 'runs:index-reply', from)).find((x) => x.detail['cached'] !== true))
  const d = m.detail
  const list = (v: unknown): number[] => (Array.isArray(v) ? v.map((x) => num(x)) : [])
  const error = d['error']
  return {
    ok: d['ok'] === true,
    errorKind: typeof error === 'object' && error !== null && 'kind' in error ? String(error.kind) : '',
    indexVersion: num(d['indexVersion']),
    runs: num(d['runs']),
    visibleRuns: num(d['visibleRuns']),
    visibleTokens: num(d['visibleTokens']),
    dailyDates: list(d['dailyDates']),
    dailyTotal: list(d['dailyTotal']),
    dailyVisible: list(d['dailyVisible']),
    cost: isRecord(d['costEstimate']) ? d['costEstimate'] : null,
  }
}

async function backToIndex(ctx: CheckContext): Promise<void> {
  await ctx.page.evaluate("window.location.hash = '#/'")
  await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: 10_000 })
}

/** The strip's days against the readout's: same starts, same totals, same shown counts. */
function compareDays(st: StripState, r: ReadoutReply): string | null {
  if (!r.ok) return `the call failed (${r.errorKind})`
  if (r.dailyDates.length !== st.days) return `${String(st.days)} days drawn, getIndexView has ${String(r.dailyDates.length)}`
  for (const [i, c] of st.columns.entries()) {
    if (c.date !== r.dailyDates[i]) return `day ${String(i)} starts at another time`
    if (c.total !== r.dailyTotal[i] || c.visible !== r.dailyVisible[i]) return `day ${String(i)}: the strip drew ${String(c.total)} (${String(c.visible)} shown), getIndexView says ${String(r.dailyTotal[i] ?? -1)} (${String(r.dailyVisible[i] ?? -1)})`
  }
  return null
}

/**
 * Drags a handle with the mouse to the edge before column `edge`. Reads the strip before letting
 * go, and counts the views that landed during the drag with a brush other than the one before it:
 * a view can land mid-drag when the index changes, but none may carry the moving brush.
 */
async function dragHandle(ctx: CheckContext, handle: 'start' | 'end', edge: number, st: StripState): Promise<{ readonly during: Screen; readonly brushedViews: number }> {
  const box = await ctx.page.getByTestId('strip-box').boundingBox()
  const h = await ctx.page.getByTestId(`strip-handle-${handle}`).boundingBox()
  if (box === null || h === null) throw new Error('No strip box or handle on screen')
  const g = st.geometry
  // A little inside the target edge, toward the column it keeps, so rounding lands on it.
  const x = box.x + g.plotLeft + edge * g.cellWidth + (handle === 'start' ? 1 : -1)
  const before = (await marks(ctx, 'runs:strip-frame')).length
  const was = JSON.stringify(st.committed)
  await ctx.page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await ctx.page.mouse.down()
  await ctx.page.mouse.move(x, h.y + h.height / 2, { steps: 10 })
  await sleep(250)
  const during = await screenNow(ctx)
  const brushedViews = (await marksFrom(ctx, 'runs:strip-frame', before)).filter((m) => JSON.stringify(m.detail['brush'] ?? null) !== was).length
  await ctx.page.mouse.up()
  return { during, brushedViews }
}

/** Sets the 30d brush to `span` from the keyboard: Right on the start handle, then Left on the end handle. */
async function brushByKeys(ctx: CheckContext, span: Span, days: number): Promise<Screen> {
  await settled(ctx, '30d', 60, (x) => x.strip?.committed === null)
  await ctx.page.getByTestId('strip-handle-start').focus()
  for (let i = 0; i < span.first; i += 1) await ctx.page.keyboard.press('ArrowRight')
  await ctx.page.getByTestId('strip-handle-end').focus()
  for (let i = 0; i < days - 1 - span.last; i += 1) await ctx.page.keyboard.press('ArrowLeft')
  await ctx.page.mouse.move(4, 4)
  return settled(ctx, '30d', 60, (x) => x.strip?.committed?.first === span.first && x.strip.committed.last === span.last)
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  const corpus = isCorpus(ctx.args)
  ctx.info('data', spec ? "the 1,070-run spec dataset, a first scan" : corpus ? 'the 10,000-run corpus, a first scan' : 'your logs, from the profile the last scan --cold left')

  await ctx.step('the app opens on the Index with a day strip', async () => {
    await ctx.page.waitForLoadState('load')
    await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: ctx.timeoutSeconds * 1000 })
    await ctx.page.getByTestId('time-strip').waitFor({ timeout: 10_000 })
    const s = await settled(ctx, '30d', ctx.timeoutSeconds)
    ctx.info('start', `${s.hash} · strip on ${s.strip?.range ?? '?'}, ${String(s.strip?.days ?? 0)} days, field ${String(s.field?.expected ?? 0)} runs`)
  })

  /* ------------------------------------------------------- per range -- */

  const ranges = [
    ['24h', '24h'],
    ['7d', '7d'],
    ['30d', '30d'],
    ['All', 'all'],
  ] as const
  const drawn: Record<string, number> = {}
  const captions: Record<string, string> = {}
  const headings: Record<string, string> = {}
  for (const [label, key] of ranges) {
    await ctx.step(`range ${label}: the strip draws each day's runs, and they match getIndexView`, async () => {
      for (let attempt = 1; ; attempt += 1) {
        await pickRange(ctx, label)
        const s = await settled(ctx, key, 60)
        const st = s.strip
        if (st === null || s.field === null) throw new Error('No strip or field state')
        if (s.selectedTab !== label) throw new Error(`The ${label} tab is not selected (${s.selectedTab})`)
        const totals = st.columns.map((c) => c.total)
        const max = Math.max(0, ...totals)
        const per = Math.max(1, Math.ceil(max / DOTS_MAX))
        if (st.columns.length !== st.days) throw new Error(`${String(st.days)} days but ${String(st.columns.length)} columns`)
        if (st.per !== per || st.maxCount !== max) throw new Error(`per ${String(st.per)} for a busiest day of ${String(max)}; expected ${String(per)}`)
        const bad = st.columns.findIndex((c) => c.dots !== Math.ceil(c.total / per))
        if (bad >= 0) throw new Error(`Day ${String(bad)} drew ${String(st.columns[bad]?.dots)} dots for ${String(st.columns[bad]?.total)} runs at ${String(per)} a dot`)
        if (Math.max(0, ...st.columns.map((c) => c.dots)) > DOTS_MAX) throw new Error('A column holds more than 12 dots')
        const format = formatOf(s.caption)
        if (!CAPTION_FORMATS.has(format)) throw new Error(`The caption's format is ${JSON.stringify(format)}`)
        const pixels = await checkPixels(ctx, st, `range-${key}`)
        const reply = await askReadout(ctx, key, st.asOf, null)
        await backToIndex(ctx)
        if (reply.ok && reply.indexVersion !== st.indexVersion && attempt < 3) {
          ctx.info(`${label} retry`, `the index changed under the check (v${String(st.indexVersion)} → v${String(reply.indexVersion)}); reading again`)
          continue
        }
        const mismatch = compareDays(st, reply)
        if (mismatch !== null) throw new Error(`Against getIndexView: ${mismatch}`)
        // The rail shows the same reply: its heading names the range, and its figures are the reply's.
        const railWrong = railDiff(s.rail, railWant(reply, key))
        if (railWrong.length > 0) throw new Error(`The rail against getIndexView: ${railWrong.join('; ')}`)
        const runs = sum(totals)
        drawn[label] = s.field.expected
        captions[label] = s.caption
        headings[label] = s.rail.header
        ctx.info(label, `${String(st.days)} days drawn, ${thousands(runs)} runs (the galaxy drew ${thousands(s.field.expected)}), ${String(per)} a dot, busiest day ${String(max)}; ${String(st.ticks)} date ticks; caption "${format}"`)
        ctx.info(`${label} counts`, `every day's count matches getIndexView's dailyStrip (same asOf, index v${String(reply.indexVersion)}): ${String(st.days)} of ${String(st.days)} days, ${thousands(runs)} runs, ${thousands(sum(reply.dailyVisible))} shown`)
        ctx.info(`${label} pixels`, pixels)
        ctx.info(`${label} rail`, `${railLine(s.rail, corpus)}: heading, est. $ and tokens equal getIndexView's (same asOf)`)
        if (label === 'All' || label === '30d') await ctx.screenshot(`strip-${key}${spec ? '-spec' : ''}`)
        return
      }
    })
  }

  await ctx.step("each range tab changes the runs drawn, the caption and the rail's EST. $ heading", async () => {
    const counts = ranges.map(([l]) => drawn[l] ?? -1)
    const distinctCaptions = new Set(ranges.map(([l]) => captions[l] ?? '')).size
    if (new Set(counts).size < 2) throw new Error(`Every range drew the same runs: ${counts.join(', ')}`)
    if (distinctCaptions < 3) throw new Error(`Only ${String(distinctCaptions)} distinct captions over four ranges`)
    const distinctHeadings = new Set(ranges.map(([l]) => headings[l] ?? '')).size
    ctx.info('runs by range', ranges.map(([l]) => `${l} ${thousands(drawn[l] ?? 0)}`).join(', '))
    ctx.info('captions', `${String(distinctCaptions)} distinct over the four ranges`)
    ctx.info('rail headings', ranges.map(([l]) => `${l} "${headings[l] ?? ''}"`).join(', '))
    if (distinctHeadings !== ranges.length) throw new Error(`The rail heading took ${String(distinctHeadings)} forms over four ranges`)
  })

  await ctx.step('on Record, Compare and Sources the range tabs stay dimmed', async () => {
    const seen: string[] = []
    for (const [hash, screen] of [
      ['#/sources', 'sources'],
      ['#/compare', 'compare'],
      ['#/run/strip-check', 'record'],
    ] as const) {
      await ctx.page.evaluate(`window.location.hash = ${JSON.stringify(hash)}`)
      await ctx.page.locator(`[data-testid="app-shell"][data-screen="${screen}"]`).waitFor({ timeout: 10_000 })
      const before = await screenNow(ctx)
      const tab = await ctx.page.getByTestId('topbar-range').getByRole('tab', { name: '7d', exact: true }).boundingBox()
      if (tab !== null) await ctx.page.mouse.click(tab.x + tab.width / 2, tab.y + tab.height / 2)
      await sleep(200)
      const after = await screenNow(ctx)
      if (before.rangeActive !== 'false' || before.disabledTabs !== 4) throw new Error(`On ${screen} the tabs are active=${before.rangeActive}, ${String(before.disabledTabs)} of 4 disabled`)
      if (after.selectedTab !== before.selectedTab) throw new Error(`A click on 7d changed the range on ${screen}`)
      seen.push(`${screen}: 4 of 4 tabs disabled, a click on 7d kept ${after.selectedTab}`)
    }
    await backToIndex(ctx)
    for (const line of seen) ctx.info('dimmed', line)
  })

  /* -------------------------------------------------------- the brush -- */

  let brushed: { readonly st: StripState; readonly field: FieldState; readonly span: Span; readonly rail: RailFigures } | null = null
  let unbrushed: { readonly st: StripState; readonly field: FieldState; readonly rail: RailFigures } | null = null
  await ctx.step('dragging the brush to three days narrows the galaxy and the rail to their runs, and the drag itself asks nothing', async () => {
    await pickRange(ctx, '30d')
    const s = await settled(ctx, '30d', 60)
    const st = s.strip
    if (st === null || s.field === null) throw new Error('No strip or field state')
    unbrushed = { st, field: s.field, rail: s.rail }
    // The three days in a row with the most shown runs, kept off the strip's two ends.
    let best = -1
    let at = -1
    for (let i = 1; i + 2 < st.days - 1; i += 1) {
      const n = sum(st.columns.slice(i, i + 3).map((c) => c.visible))
      if (n > best) {
        best = n
        at = i
      }
    }
    if (at < 0 || best <= 0) throw new Error('No three days in a row with runs')
    const span = { first: at, last: at + 2 }
    const before = { strip: (await marks(ctx, 'runs:strip-frame')).length, field: (await marks(ctx, 'runs:index-frame')).length }

    const first = await dragHandle(ctx, 'start', span.first, st)
    const midStart = first.during.strip
    if (midStart === null || !midStart.dragging || midStart.brush?.first !== span.first || midStart.dimmed !== span.first) {
      throw new Error(`Mid-drag the strip shows ${JSON.stringify(midStart?.brush)} dragging=${String(midStart?.dragging)}, ${String(midStart?.dimmed)} dim`)
    }
    const half = await settled(ctx, '30d', 30, (x) => x.strip?.committed?.first === span.first && x.strip.committed.last === st.days - 1)
    if (half.strip === null) throw new Error('No strip after the first drag')
    const second = await dragHandle(ctx, 'end', span.last + 1, half.strip)
    const midEnd = second.during.strip
    if (midEnd === null || !midEnd.dragging || midEnd.brush?.last !== span.last || midEnd.dimmed !== st.days - 3) throw new Error(`Mid-drag the strip shows ${JSON.stringify(midEnd?.brush)}`)
    const done = await settled(ctx, '30d', 30, (x) => x.strip?.committed?.first === span.first && x.strip.committed.last === span.last)
    if (first.brushedViews + second.brushedViews > 0) throw new Error(`${String(first.brushedViews + second.brushedViews)} views with a new brush arrived before the mouse let go`)
    const views = (await marksFrom(ctx, 'runs:strip-frame', before.strip)).length
    const fieldViews = (await marksFrom(ctx, 'runs:index-frame', before.field)).length
    const dst = done.strip
    const field = done.field
    if (dst === null || field === null) throw new Error('No state after the drag')
    const want = sum(dst.columns.slice(span.first, span.last + 1).map((c) => c.visible))
    if (field.visibleExpected !== want) throw new Error(`The galaxy shows ${String(field.visibleExpected)} runs; the three days hold ${String(want)}`)
    if (field.expected !== unbrushed.field.expected || field.dots !== field.expected) throw new Error(`The galaxy drew ${String(field.dots)} of ${String(field.expected)} runs (was ${String(unbrushed.field.expected)})`)
    if (dst.dimmed !== dst.days - 3) throw new Error(`${String(dst.dimmed)} columns dim, not ${String(dst.days - 3)}`)
    // The rail keeps the range's heading and drops to the three days' totals; the last step checks them against getIndexView.
    if (done.rail.header !== s.rail.header) throw new Error(`The rail heading changed with the brush, to ${JSON.stringify(done.rail.header)}`)
    if (done.rail.tokens === s.rail.tokens) throw new Error("The rail's tokens did not change with the brush")
    if (s.rail.state === 'priced' && done.rail.cost === s.rail.cost) throw new Error("The rail's est. $ did not change with the brush")
    brushed = { st: dst, field, span, rail: done.rail }
    ctx.info('brush', `days ${String(span.first)} to ${String(span.last)} of ${String(dst.days)} (the busiest three); ${String(dst.dimmed)} columns dim`)
    ctx.info('galaxy', `${thousands(field.visibleExpected)} of ${thousands(field.expected)} runs shown, the rest dimmed; the three days hold ${thousands(want)}`)
    ctx.info('requests', `two drags, ${String(views)} new strip views and ${String(fieldViews)} new galaxy views, one per release; mid-drag the strip showed the moving brush with nothing asked`)
    ctx.info('rail', `${railLine(s.rail, corpus)} → ${railLine(done.rail, corpus)}`)
    await ctx.screenshot(`strip-brush${spec ? '-spec' : ''}`)
    const box = await ctx.page.getByTestId('index-strip').boundingBox()
    if (box !== null) await ctx.page.screenshot({ path: join(ctx.outDir, `strip-brush-crop${spec ? '-spec' : ''}.png`), clip: box })
  })

  await ctx.step('hovering a day shows "<date> · <n> runs"', async () => {
    if (brushed === null) throw new Error('No brush')
    const { st, span } = brushed
    const box = await ctx.page.getByTestId('strip-box').boundingBox()
    if (box === null) throw new Error('No strip box')
    const g = st.geometry
    const i = span.first + 1
    await ctx.page.mouse.move(box.x + g.plotLeft + (i + 0.5) * g.cellWidth, box.y + (g.frameTop + g.frameBottom) / 2)
    const s = await until(ctx, 'strip tooltip', 5, async () => {
      const now = await screenNow(ctx)
      return now.tooltip !== '' ? now : undefined
    })
    const m = /^[A-Z][a-z]{2} \d{1,2} · (\d+) runs?$/.exec(s.tooltip)
    if (m === null) throw new Error(`The tooltip reads in the format ${JSON.stringify(formatOf(s.tooltip))}`)
    const shown = st.columns[i]?.visible ?? -1
    if (Number(m[1]) !== shown) throw new Error(`The tooltip says ${String(m[1])} runs; the day shows ${String(shown)}`)
    ctx.info('tooltip', `format "${formatOf(s.tooltip.replace(/· \d+ /, '· N '))}", count matches the day`)
    await ctx.page.mouse.move(4, 4)
  })

  await ctx.step('Left and Right nudge a focused handle by a day; the handles are sliders', async () => {
    if (brushed === null) throw new Error('No brush')
    const { span } = brushed
    const commitWith = (want: Span) => (x: Screen) => x.strip?.committed?.first === want.first && x.strip.committed.last === want.last
    await ctx.page.getByTestId('strip-handle-end').click()
    let s = await screenNow(ctx)
    if (s.focused !== 'strip-handle-end') throw new Error(`A click on the end handle focused ${JSON.stringify(s.focused)}`)
    if (s.start?.role !== 'slider' || s.end?.role !== 'slider' || s.start.label !== 'Start date' || s.end.label !== 'End date') throw new Error(`Handles: ${JSON.stringify([s.start, s.end])}`)
    await ctx.page.keyboard.press('ArrowLeft')
    s = await settled(ctx, '30d', 30, commitWith({ first: span.first, last: span.last - 1 }))
    if (s.end?.now !== span.last - 1) throw new Error(`aria-valuenow reads ${String(s.end?.now)}`)
    const twoDays = s.field?.visibleExpected ?? -1
    await ctx.page.keyboard.press('ArrowRight')
    s = await settled(ctx, '30d', 30, commitWith(span))
    await ctx.page.getByTestId('strip-handle-start').focus()
    await ctx.page.keyboard.press('ArrowLeft')
    s = await settled(ctx, '30d', 30, commitWith({ first: span.first - 1, last: span.last }))
    if (s.start?.now !== span.first - 1) throw new Error(`aria-valuenow reads ${String(s.start?.now)}`)
    ctx.info('keys', `End handle Left: days ${String(span.first)} to ${String(span.last - 1)} (${thousands(twoDays)} runs shown); Right: back to ${String(span.last)}; Start handle Left: from ${String(span.first - 1)}; aria-valuenow follows`)
    ctx.info('sliders', `role="slider", "Start date" and "End date", aria-valuemax ${String(s.end?.max ?? -1)}`)
  })

  await ctx.step('Home on a handle gives back the whole range', async () => {
    await ctx.page.keyboard.press('Home')
    const s = await settled(ctx, '30d', 30, (x) => x.strip?.committed === null && x.strip.brushRange === null)
    if (s.field === null || unbrushed === null) throw new Error('No state')
    if (s.field.visibleExpected !== unbrushed.field.visibleExpected) throw new Error(`After Home the galaxy shows ${String(s.field.visibleExpected)} of ${String(s.field.expected)}; before the brush it showed ${String(unbrushed.field.visibleExpected)}`)
    ctx.info('Home', `no brush; the galaxy shows ${thousands(s.field.visibleExpected)} of ${thousands(s.field.expected)} runs again, ${String(s.strip?.dimmed ?? -1)} columns dim`)
  })

  await ctx.step('getIndexView with that brush gives the counts the Index showed, and the figures the rail showed', async () => {
    if (brushed === null || unbrushed === null) throw new Error('No brush')
    const before = unbrushed
    let { st, field, rail } = brushed
    const { span } = brushed
    // A live log can move the index between the brush and the readout's call. Then the brush is
    // set again from the keyboard (the readout's page took the Index away), and asked again.
    for (let attempt = 1; ; attempt += 1) {
      if (st.brushRange === null) throw new Error('The brushed view carried no brushRange')
      const withBrush = await askReadout(ctx, '30d', st.asOf, st.brushRange)
      const without = await askReadout(ctx, '30d', before.st.asOf, null)
      await backToIndex(ctx)
      if (!withBrush.ok || !without.ok) throw new Error(`The readout's call failed (${withBrush.errorKind || without.errorKind})`)
      if (withBrush.indexVersion !== st.indexVersion && attempt < 4) {
        ctx.info('retry', `the index moved on (v${String(st.indexVersion)} → v${String(withBrush.indexVersion)}) since the brush; brushing again from the keyboard`)
        const again = await brushByKeys(ctx, span, st.days)
        if (again.strip === null || again.field === null) throw new Error('No state after brushing again')
        st = again.strip
        field = again.field
        rail = again.rail
        continue
      }
      if (withBrush.indexVersion !== st.indexVersion) throw new Error(`The index moved on under every attempt (last v${String(st.indexVersion)} → v${String(withBrush.indexVersion)})`)
      if (withBrush.visibleRuns !== field.visibleExpected) throw new Error(`getIndexView with the brush shows ${String(withBrush.visibleRuns)} runs; the galaxy showed ${String(field.visibleExpected)}`)
      if (!(withBrush.visibleTokens < without.visibleTokens)) throw new Error('Tokens did not drop with the brush')
      const mismatch = compareDays(st, withBrush)
      if (mismatch !== null) throw new Error(`Strip against getIndexView with the brush: ${mismatch}`)
      // The rail's totals with the brush are getIndexView's with that brush, under the 30d heading.
      const railWrong = railDiff(rail, railWant(withBrush, '30d'))
      if (railWrong.length > 0) throw new Error(`The brushed rail against getIndexView with the brush: ${railWrong.join('; ')}`)
      if (rail.tokens === before.rail.tokens) throw new Error("The rail's tokens did not drop with the brush")
      ctx.info('getIndexView', `brushed: ${thousands(withBrush.visibleRuns)} of ${thousands(withBrush.runs)} runs visible, ${thousands(withBrush.visibleTokens)} tokens; unbrushed: ${thousands(without.visibleRuns)} visible, ${thousands(without.visibleTokens)} tokens; the galaxy showed ${thousands(field.visibleExpected)}`)
      ctx.info('rail with the brush', `${railLine(rail, corpus)}: heading, est. $ and tokens equal getIndexView's with the brush (index v${String(withBrush.indexVersion)}); unbrushed it read ${railLine(before.rail, corpus)}`)
      return
    }
  })

  if (spec) {
    await ctx.step('screenshot of the strip on All, to look at', async () => {
      await pickRange(ctx, 'All')
      await settled(ctx, 'all', 60)
      await ctx.page.mouse.move(4, 4)
      await ctx.screenshot('strip-all-spec-full')
      const box = await ctx.page.getByTestId('index-strip').boundingBox()
      if (box !== null) await ctx.page.screenshot({ path: join(ctx.outDir, 'strip-all-spec-crop.png'), clip: box })
      ctx.info('screenshot', 'strip-all-spec-full and strip-all-spec-crop.png')
    })
  }
}

export default defineCheck({
  description: 'The day strip: real counts per local day against getIndexView, the brush by mouse and keyboard, range tabs. --spec-dataset or --corpus for a corpus.',
  flags: ['--corpus', '--spec-dataset'],
  prepare,
  run,
})
