/// <reference lib="dom" />
// What the record page's checks share: picking runs, opening one, reading the river's state, the
// page's reader calls and frame timing. Checks print counts, ids, kinds, px and times only.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { CheckContext } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, seedWarmProfile, sleep, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import type { Manifest } from './corpus.ts'
import { MANIFEST } from './corpus.ts'

export function prepareRecord(profile: string, args: readonly string[]): void {
  if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, ['--spec-dataset'])
  else seedWarmProfile(profile, ['--warm'])
}

export const isSpec = (ctx: CheckContext): boolean => ctx.args.includes('--spec-dataset')

export const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.map(num) : [])
export const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : [])

/** One run of the index. `title` and `path` stay on this machine: never print them. */
export interface IndexedRun {
  readonly runId: string
  readonly title: string
  readonly path: string
  readonly wallMs: number
  readonly steps: number
  readonly subAgents: number
  readonly turns: number
  readonly waits: number
}

/** Waits for the launch scan, then lists every run through the readouts page. */
export async function indexRows(ctx: CheckContext): Promise<IndexedRun[]> {
  ctx.info('data', isSpec(ctx) ? 'the fictional spec dataset, written into the profile' : 'your logs, from the profile the last scan --cold left')
  const stream = new Stream(ctx)
  await openReadouts(ctx, 'record-readout')
  await ctx.step('the launch scan finishes', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
  })
  return ctx.step('the index lists every run', async () => {
    const from = (await marksFrom(ctx, 'runs:record-rows', 0)).length
    await ctx.page.getByTestId('record-rows').click()
    const deadline = Date.now() + ctx.timeoutSeconds * 1000
    for (;;) {
      const [mark] = await marksFrom(ctx, 'runs:record-rows', from)
      if (mark !== undefined) {
        const rows = records(mark.detail['rows']).map((r) => ({ runId: str(r['runId']), title: str(r['title']), path: str(r['path']), wallMs: num(r['wallMs']), steps: num(r['steps']), subAgents: num(r['subAgents']), turns: num(r['turns']), waits: num(r['waits']) }))
        ctx.info('runs', String(rows.length))
        return rows
      }
      if (Date.now() > deadline) throw new Error('No rows came')
      await sleep(100)
    }
  })
}

/** A river run of the fictional corpus, by shape. */
export function corpusRun(ctx: CheckContext, rows: readonly IndexedRun[], shape: 'river-short' | 'river-long'): IndexedRun {
  const manifest: Manifest = JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8'))
  const found = manifest.rivers.find((r) => r.shape === shape)
  const row = rows.find((r) => r.runId === `claude_code:${found?.sessionId ?? ''}`)
  if (row === undefined) throw new Error(`The corpus has no ${shape} run`)
  return row
}

export function most(rows: readonly IndexedRun[], of: (r: IndexedRun) => number): IndexedRun {
  const [top] = [...rows].sort((a, b) => of(b) - of(a))
  if (top === undefined) throw new Error('No runs to pick')
  return top
}

export function medianBySteps(rows: readonly IndexedRun[]): IndexedRun {
  const sorted = [...rows].sort((a, b) => a.steps - b.steps)
  const mid = sorted[Math.floor(sorted.length / 2)]
  if (mid === undefined) throw new Error('No runs to pick')
  return mid
}

/** The river's `data-state`, as the scene writes it. */
export interface RiverState {
  readonly runId: string | null
  readonly steps: number
  readonly complete: boolean
  readonly dots: number
  readonly view: { readonly startU: number; readonly endU: number }
  readonly plot: { readonly left: number; readonly width: number; readonly y0: number; readonly axisY: number }
  readonly breakXs: readonly { readonly stream: readonly [number, number]; readonly axis: readonly [number, number] }[]
  readonly labels: number
  readonly lanesAbove: number
  readonly lanesBelow: number
  readonly hovered: string | null
  readonly hoverRings: number
  readonly selected: string | null
  readonly selectedSequence: number | null
  readonly selectedWait: string | null
  readonly playheadU: number | null
  readonly playing: boolean
  readonly glyphs: readonly { readonly x: number; readonly y: number; readonly count: number }[]
  readonly pxPerSubAgent: number | null
  readonly failures: readonly { readonly x: number; readonly count: number }[]
  readonly limitStops: readonly { readonly x: number; readonly count: number; readonly label: string | null }[]
}

export interface Page {
  readonly status: string
  readonly state: RiverState | null
  readonly empty: string
  readonly rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
  readonly tooltip: Record<string, string> | null
  readonly legend: readonly string[]
}

function readRiver(): Page {
  const box = document.querySelector<HTMLElement>('[data-testid="river"]')
  const canvas = document.querySelector<HTMLElement>('[data-testid="river-canvas"]')
  const r = canvas?.getBoundingClientRect()
  const raw = box?.dataset['state']
  const tip = document.querySelector('[data-testid="tooltip"]')
  const parts: Record<string, string> = {}
  if (tip !== null) {
    for (const el of tip.querySelectorAll<HTMLElement>('[data-part]')) parts[el.dataset['part'] ?? ''] = el.textContent.trim()
    parts['cost'] = tip.querySelector('[data-slot="tooltip-cost"]')?.textContent.trim() ?? ''
    parts['tokens'] = tip.querySelector('[data-slot="tooltip-tokens"]')?.textContent.trim() ?? ''
    parts['kind'] = tip.querySelector<HTMLElement>('[data-slot="tooltip"]')?.dataset['kind'] ?? ''
  }
  return {
    status: box?.dataset['status'] ?? '',
    state: raw === undefined ? null : (JSON.parse(raw) as RiverState),
    empty: document.querySelector('[data-testid="river-empty"]')?.textContent.trim() ?? '',
    rect: { left: r?.left ?? 0, top: r?.top ?? 0, width: r?.width ?? 0, height: r?.height ?? 0 },
    tooltip: tip === null ? null : parts,
    legend: [...document.querySelectorAll('[aria-label="River legend"] li')].map((li) => li.textContent.trim()),
  }
}

export const page = (ctx: CheckContext): Promise<Page> => ctx.page.evaluate(readRiver)
export const frames = (ctx: CheckContext): Promise<void> => ctx.page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))

/** Polls the page until `test` holds, or fails naming `what`. */
export async function until(ctx: CheckContext, what: string, test: (p: Page) => boolean, ms = 5000): Promise<Page> {
  const deadline = Date.now() + ms
  for (;;) {
    const p = await page(ctx)
    if (test(p)) return p
    if (Date.now() > deadline) throw new Error(`${what} (river status ${p.status})`)
    await sleep(50)
  }
}

/** The state, once it holds. */
export async function stateWhen(ctx: CheckContext, what: string, test: (s: RiverState) => boolean, ms = 5000): Promise<RiverState> {
  const p = await until(ctx, what, (q) => q.state !== null && test(q.state), ms)
  if (p.state === null) throw new Error(what)
  return p.state
}

/**
 * Sets `#/run/<id>` and waits for the river's first full frame of that run. The time runs from
 * the hash change to the frame's mark, both on the page's clock.
 */
export async function openRiver(ctx: CheckContext, runId: string): Promise<{ readonly mark: Mark; readonly ms: number }> {
  const hash = `#/run/${encodeURIComponent(runId)}`
  if ((await ctx.page.evaluate(() => window.location.hash)) === hash) {
    await ctx.page.evaluate("window.location.hash = '#/'")
    await ctx.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="app-shell"]')?.dataset['screen'] === 'index', undefined, { timeout: 10_000 })
  }
  const t0: unknown = await ctx.page.evaluate(`(() => { const t = performance.now(); window.location.hash = ${JSON.stringify(hash)}; return t })()`)
  const mark = await riverFrameOf(ctx, runId, num(t0))
  return { mark, ms: mark.at - num(t0) }
}

/** The run's first full frame after `since` on the page's clock. The river drops old marks, so a count of them says nothing. */
export async function riverFrameOf(ctx: CheckContext, runId: string, since: number): Promise<Mark> {
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const mark = (await marksFrom(ctx, 'runs:river-frame', 0)).find((m) => m.detail['runId'] === runId && m.at >= since)
    if (mark !== undefined) {
      await frames(ctx)
      return mark
    }
    if (Date.now() > deadline) throw new Error(`The river never drew ${runId} whole`)
    await sleep(100)
  }
}

/** The reader calls the record page has had answered, after call number `since`. */
export async function calls(ctx: CheckContext, since = 0): Promise<Record<string, unknown>[]> {
  const marks = await marksFrom(ctx, 'runs:record-call', 0)
  return marks.map((m) => m.detail).filter((d) => num(d['n']) > since)
}

export async function lastCall(ctx: CheckContext): Promise<number> {
  return Math.max(0, ...(await calls(ctx)).map((d) => num(d['n'])))
}

export const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? Number.NaN
}

export interface FrameTiming {
  readonly frames: number
  readonly fps: number
  readonly p95: number
  readonly slowest: number
  /** The river's own script time per frame it drew, at p95. */
  readonly draw95: number
}

/** Times every frame while `act` drives the page. */
export async function timed(ctx: CheckContext, act: () => Promise<void>): Promise<FrameTiming> {
  await ctx.page.evaluate(`(() => {
    const s = window.__rxFrames = { t: [], d: [], n: '', on: true }
    const loop = (now) => {
      if (!s.on) return
      s.t.push(now)
      // Each frame the river drew counts once: its state holds the last one until the next.
      const m = /"drawMs":([0-9.]+),"frames":([0-9]+)/.exec(document.querySelector('[data-testid="river"]')?.dataset.state ?? '')
      if (m && m[2] !== s.n) { if (s.n !== '') s.d.push(Number(m[1])); s.n = m[2] }
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  })()`)
  await act()
  const got: unknown = await ctx.page.evaluate('(() => { const s = window.__rxFrames; s.on = false; return { t: s.t, d: s.d } })()')
  return frameTiming(numbers(isRecord(got) ? got['t'] : []), numbers(isRecord(got) ? got['d'] : []))
}

/** Frame timing from the animation-frame timestamps (ms) and the river's draw times (ms). */
export function frameTiming(t: readonly number[], draws: readonly number[]): FrameTiming {
  const gaps = t.slice(1).map((v, i) => v - (t[i] ?? v))
  const total = (t.at(-1) ?? 0) - (t[0] ?? 0)
  return { frames: t.length, fps: total > 0 ? (gaps.length * 1000) / total : 0, p95: percentile(gaps, 0.95), slowest: Math.max(0, ...gaps), draw95: percentile(draws, 0.95) }
}

export const timingText = (f: FrameTiming): string => `${f.fps.toFixed(1)} fps over ${String(f.frames)} frames; frame p95 ${f.p95.toFixed(1)} ms, slowest ${f.slowest.toFixed(1)} ms; river draw p95 ${Number.isNaN(f.draw95) ? '—' : `${f.draw95.toFixed(1)} ms`}`

/** Parks the pointer on the detail panel, away from every tooltip. */
export async function quiet(ctx: CheckContext): Promise<void> {
  await ctx.page.getByTestId('record-detail-slot').hover({ position: { x: 20, y: 20 } })
  await sleep(150)
}

export interface TableRow {
  readonly id: string
  readonly tone: string
  readonly cells: readonly string[]
  readonly dot: boolean
  readonly selected: boolean
}

export function readRows(): TableRow[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="step-table"] tr[data-row-id]')].map((tr) => ({
    id: tr.dataset['rowId'] ?? '',
    tone: tr.dataset['tone'] ?? '',
    cells: [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()),
    dot: tr.querySelector('[data-slot="tool-dot"]') !== null,
    selected: tr.getAttribute('aria-selected') === 'true',
  }))
}

export const tableRows = (ctx: CheckContext): Promise<TableRow[]> => ctx.page.evaluate(readRows)

/** Scrolls the step table from the top until a loaded row passes `test`; null when none does. */
export async function findRow(ctx: CheckContext, test: (row: TableRow) => boolean): Promise<TableRow | null> {
  const viewport = '[data-testid="step-table"] [data-slot="table-viewport"]'
  await ctx.page.evaluate(`document.querySelector(${JSON.stringify(viewport)}).scrollTop = 0`)
  for (;;) {
    await frames(ctx)
    const rows = await tableRows(ctx)
    if (rows.some((r) => r.id.startsWith('pending:'))) {
      await sleep(50)
      continue
    }
    const hit = rows.find(test)
    if (hit !== undefined) {
      await ctx.page.locator(`[data-testid="step-table"] tr[data-row-id="${hit.id}"]`).scrollIntoViewIfNeeded()
      return hit
    }
    const moved: unknown = await ctx.page.evaluate(`(() => { const v = document.querySelector(${JSON.stringify(viewport)}); const was = v.scrollTop; v.scrollTop = was + 240; return v.scrollTop > was })()`)
    if (moved !== true) return null
  }
}

export async function clickRow(ctx: CheckContext, id: string): Promise<void> {
  await ctx.page.locator(`[data-testid="step-table"] tr[data-row-id="${id}"] td`).first().click()
}

export interface Detail {
  readonly kind: string
  readonly step: string
  readonly heading: string
  readonly outputLines: number
  readonly failLines: number
  readonly diffAdds: number
  readonly diffDels: number
  readonly file: boolean
  readonly query: boolean
  readonly command: boolean
  readonly lane: boolean
  readonly errorBadge: boolean
  readonly prompt: boolean
}

export function readDetail(): Detail {
  const d = document.querySelector<HTMLElement>('[data-testid="step-detail"]')
  const has = (id: string): boolean => d?.querySelector(`[data-testid="${id}"]`) != null
  return {
    kind: d?.dataset['kind'] ?? '',
    step: d?.dataset['step'] ?? '',
    heading: d?.querySelector('h2')?.textContent.trim() ?? '',
    outputLines: Number(d?.querySelector<HTMLElement>('[data-testid="detail-output"]')?.dataset['lines'] ?? 0),
    failLines: d?.querySelectorAll('[data-fail="true"]').length ?? 0,
    diffAdds: d?.querySelectorAll('[data-line="add"]').length ?? 0,
    diffDels: d?.querySelectorAll('[data-line="del"]').length ?? 0,
    file: has('detail-file'),
    query: has('detail-query'),
    command: has('detail-command'),
    lane: has('detail-lane'),
    errorBadge: [...(d?.querySelectorAll('span') ?? [])].some((s) => s.textContent.trim() === 'ERROR'),
    prompt: has('detail-prompt'),
  }
}

export const detail = (ctx: CheckContext): Promise<Detail> => ctx.page.evaluate(readDetail)

export async function detailOf(ctx: CheckContext, id: string): Promise<Detail> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const d = await detail(ctx)
    if (d.step === id) return d
    if (Date.now() > deadline) throw new Error(`The detail never showed ${id} (it reads ${d.kind})`)
    await sleep(20)
  }
}
