/// <reference lib="dom" />
// `river`: the record page's river in the built app, held against the `getRecordView` reply it
// drew from.
//
//   node scripts/app-check.mjs scan --cold --timeout 300            once, to leave your profile
//   node scripts/app-check.mjs river --timeout 300                  your logs, from that profile
//   node scripts/app-check.mjs river --spec-dataset --timeout 300   the spec dataset corpus
//
// It opens each run by setting `#/run/<id>`, as Enter in the search palette will, and reads the
// `runs:river-frame` mark the river sets on its first full frame: every dot's place, every wait
// gap and break, and the reply's own counts (steps, sub-agent steps, waits, idle gaps). For your
// logs it opens the median run by steps; with `--spec-dataset`, the median run and both river
// runs. For each it prints and checks:
//
// 1. step dots drawn against the main stream's steps (steps less sub-agent steps), wait gaps
//    against waits, breaks on the stream and on the axis against idle gaps, and the time from
//    the hash change to the first full frame;
// 2. each break cuts the stream and the axis at the same x, 26 px wide unzoomed (narrower only
//    when the breaks would take more than half the plot);
// 3. each wait is a dashed gap with its `waited on you <dur>` label, and no dot sits inside one;
// 4. on the short river run (or your median run): scroll zooms about the pointer, a zoom on a
//    break widens it, dragging pans, Left and Right move the selection one step, and hovering a
//    dot draws one white ring and shows the step card (number, tool, time, est. $, tokens,
//    summary);
// 5. with `--spec-dataset`, two runs this check adds: one with no tool calls shows the straight
//    baseline and says so, and one with a step whose tokens the log does not give draws it at
//    2.5 px.
//
// It screenshots the short river run, whole and with a dot hovered, to compare by eye, and the
// long run and the run with no tool calls.
// It prints counts, ids, kinds and px: never a title, project, summary or path.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, seedWarmProfile, sleep, SOURCES_CONFIG, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import type { Manifest } from './corpus.ts'
import { MANIFEST, ROOT_OF } from './corpus.ts'
import type { Row } from './record.ts'
import { rowsOf } from './record.ts'

const BREAK_PX = 26
const UNMEASURED_PX = 2.5
/** Two x positions this close are the same place. */
const SAME_PX = 0.5

/** The two runs the check adds to the spec dataset, by their run number in the corpus's id scheme. */
const EXTRA_RUNS = { noTools: 0x3ffc, unmeasured: 0x3ffb } as const
const EXTRA_SOURCE = 'river-check'
const hex4 = (n: number): string => n.toString(16).padStart(4, '0')
const sessionOf = (n: number): string => `00000000-0000-${hex4(n)}-8000-000000000101`
const extraRunId = (n: number): string => `claude_code:${sessionOf(n)}`

/** One Claude Code session file: a prompt, the given tool calls, and a closing reply. */
function sessionText(n: number, start: number, calls: readonly { readonly at: number; readonly tool: string; readonly input: Record<string, unknown>; readonly usage: boolean }[]): string {
  const sessionId = sessionOf(n)
  const cwd = '/home/dev/projects/docs-site'
  let k = 0
  const uuid = (): string => `00000000-0000-${hex4(n)}-9000-${(k += 1).toString(16).padStart(12, '0')}`
  const base = (at: number): Record<string, unknown> => ({ parentUuid: null, isSidechain: false, userType: 'external', cwd, sessionId, version: '2.9.0', gitBranch: 'main', entrypoint: 'cli', uuid: uuid(), timestamp: new Date(at).toISOString() })
  const usage = { input_tokens: 3, output_tokens: 120, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 400, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 400 } }
  const assistant = (at: number, content: unknown, withUsage: boolean): string => {
    const id = `R${hex4(n)}${(k += 1).toString(16).padStart(8, '0')}`
    const message: Record<string, unknown> = { model: 'claude-opus-5', id: `msg_${id}`, type: 'message', role: 'assistant', content, stop_reason: null }
    if (withUsage) message['usage'] = usage
    return JSON.stringify({ ...base(at), type: 'assistant', requestId: `req_${id}`, message })
  }
  const lines = [JSON.stringify({ type: 'permission-mode', permissionMode: 'default', sessionId }), JSON.stringify({ ...base(start), type: 'user', message: { role: 'user', content: 'Tidy the docs index page.' } })]
  for (const c of calls) {
    const id = `toolu_${hex4(n)}${(k += 1).toString(16).padStart(8, '0')}`
    lines.push(assistant(c.at, [{ type: 'tool_use', id, name: c.tool, input: c.input }], c.usage))
    lines.push(JSON.stringify({ ...base(c.at + 1500), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }))
  }
  const last = calls.at(-1)?.at ?? start
  lines.push(assistant(last + 20_000, [{ type: 'text', text: 'Done: the index page is tidy.' }], true))
  return `${lines.join('\n')}\n`
}

/** A run with no tool calls, and a run whose first step's call carried no usage, in their own source. */
function addExtraRuns(profile: string): void {
  const root = join(profile, 'corpus', EXTRA_SOURCE, ROOT_OF.claude_code)
  const slug = '-home-dev-projects-docs-site'
  const start = Date.UTC(2026, 10, 18, 10)
  const files = [
    { n: EXTRA_RUNS.noTools, text: sessionText(EXTRA_RUNS.noTools, start, []) },
    {
      n: EXTRA_RUNS.unmeasured,
      text: sessionText(EXTRA_RUNS.unmeasured, start + 3_600_000, [
        { at: start + 3_600_000 + 5_000, tool: 'Read', input: { file_path: '/home/dev/projects/docs-site/docs/index.md' }, usage: false },
        { at: start + 3_600_000 + 40_000, tool: 'Edit', input: { file_path: '/home/dev/projects/docs-site/docs/index.md', old_string: 'a', new_string: 'b' }, usage: true },
        { at: start + 3_600_000 + 90_000, tool: 'Bash', input: { command: 'pnpm build' }, usage: true },
      ]),
    },
  ]
  for (const f of files) {
    const target = join(root, slug, `${sessionOf(f.n)}.jsonl`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, f.text)
  }
  const configPath = join(profile, 'config', SOURCES_CONFIG)
  const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!isRecord(config) || !Array.isArray(config['sources'])) throw new Error('The corpus wrote no source list')
  const sources: unknown[] = [...config['sources'], { id: 'src-river-check', rootPath: root, runner: 'claude_code', label: EXTRA_SOURCE, host: { kind: 'windows' }, addedAt: Date.now(), lastScannedAt: null }]
  writeFileSync(configPath, `${JSON.stringify({ ...config, sources }, null, 2)}\n`)
}

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--spec-dataset')) {
    prepareCorpusProfile(profile, ['--spec-dataset'])
    addExtraRuns(profile)
  } else seedWarmProfile(profile, ['--warm'])
}

/** The river's `data-state`, as the scene writes it. */
interface RiverState {
  readonly runId: string | null
  readonly steps: number
  readonly complete: boolean
  readonly dots: number
  readonly view: { readonly startU: number; readonly endU: number }
  readonly plot: { readonly left: number; readonly width: number; readonly y0: number; readonly axisY: number }
  readonly breakXs: readonly { readonly stream: readonly [number, number]; readonly axis: readonly [number, number] }[]
  readonly labels: number
  readonly hovered: string | null
  readonly hoverRings: number
  readonly selected: string | null
  readonly selectedSequence: number | null
}

interface Page {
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

const page = (ctx: CheckContext): Promise<Page> => ctx.page.evaluate(readRiver)
const frames = (ctx: CheckContext): Promise<void> => ctx.page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))

/** Polls the page until `test` holds, or fails naming `what`. */
async function until(ctx: CheckContext, what: string, test: (p: Page) => boolean, ms = 5000): Promise<Page> {
  const deadline = Date.now() + ms
  for (;;) {
    const p = await page(ctx)
    if (test(p)) return p
    if (Date.now() > deadline) throw new Error(`${what} (river status ${p.status})`)
    await sleep(50)
  }
}

const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.map(num) : [])
const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : [])
const pair = (v: unknown): { x0: number; x1: number } => (isRecord(v) ? { x0: num(v['x0']), x1: num(v['x1']) } : { x0: Number.NaN, x1: Number.NaN })

/**
 * Sets `#/run/<id>` and waits for the river's first full frame of that run. The time runs from
 * the hash change to the frame's mark, both on the page's clock.
 */
async function openRiver(ctx: CheckContext, runId: string): Promise<{ readonly mark: Mark; readonly ms: number }> {
  const hash = `#/run/${encodeURIComponent(runId)}`
  if ((await ctx.page.evaluate(() => window.location.hash)) === hash) {
    await ctx.page.evaluate("window.location.hash = '#/'")
    await ctx.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="app-shell"]')?.dataset['screen'] === 'index', undefined, { timeout: 10_000 })
  }
  const from = (await marksFrom(ctx, 'runs:river-frame', 0)).length
  const t0: unknown = await ctx.page.evaluate(`(() => { const t = performance.now(); window.location.hash = ${JSON.stringify(hash)}; return t })()`)
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const mark = (await marksFrom(ctx, 'runs:river-frame', from)).find((m) => m.detail['runId'] === runId)
    if (mark !== undefined) {
      await frames(ctx)
      return { mark, ms: mark.at - num(t0) }
    }
    if (Date.now() > deadline) throw new Error(`The river never drew ${runId} whole`)
    await sleep(100)
  }
}

/**
 * One run's first full frame against its reply: dots, wait gaps and breaks counted, each break
 * at one x on the stream and the axis, each wait labeled with no dot inside it. Returns the
 * frame's detail.
 */
function checkFrame(ctx: CheckContext, label: string, mark: Mark, ms: number): Record<string, unknown> {
  const d = mark.detail
  const stepCount = num(d['stepCount'])
  const mainSteps = stepCount - num(d['subAgentSteps'])
  const dots = num(d['dots'])
  const waitGaps = records(d['waitGaps'])
  const inBreaks = Array.isArray(d['waitsInBreaks']) ? d['waitsInBreaks'].length : 0
  const breaks = records(d['breaks'])
  const plot = isRecord(d['plot']) ? d['plot'] : {}
  const plotWidth = num(plot['width'])
  const idle = num(d['replyIdleGaps'])
  const waits = num(d['replyWaits'])
  ctx.info(`${label} dots`, `${String(dots)} step dots drawn; main stream holds ${String(mainSteps)} (${String(stepCount)} steps less ${String(num(d['subAgentSteps']))} in sub-agents); the river holds ${String(num(d['steps']))}`)
  ctx.info(`${label} waits`, `${String(waitGaps.length)} dashed wait gaps and ${String(inBreaks)} waits squeezed in a break, against ${String(waits)} waits in the reply (run says ${String(num(d['waitCount']))})`)
  const streamCuts = breaks.filter((b) => isRecord(b['stream'])).length
  const axisCuts = breaks.filter((b) => isRecord(b['axis'])).length
  ctx.info(`${label} breaks`, `${String(streamCuts)} on the stream and ${String(axisCuts)} on the axis, against ${String(idle)} idle gaps`)
  ctx.timing(`${label}: hash change to first full frame`, Math.round(ms))
  if (dots !== mainSteps || num(d['steps']) !== mainSteps) throw new Error(`${label}: ${String(dots)} dots for ${String(mainSteps)} main-stream steps`)
  if (waitGaps.length + inBreaks !== waits || waits !== num(d['waitCount'])) throw new Error(`${label}: ${String(waitGaps.length)} + ${String(inBreaks)} waits drawn for ${String(waits)}`)
  if (streamCuts !== idle || axisCuts !== idle) throw new Error(`${label}: ${String(streamCuts)} stream and ${String(axisCuts)} axis breaks for ${String(idle)} idle gaps`)

  // 2. Each break at one x on both lines, 26 px wide unless the breaks would take more than half the plot.
  const want = breaks.length === 0 ? BREAK_PX : Math.min(BREAK_PX, (plotWidth * 0.5) / breaks.length)
  const off: string[] = []
  const xs: string[] = []
  for (const b of breaks) {
    const s = pair(b['stream'])
    const a = pair(b['axis'])
    xs.push(`${s.x0.toFixed(1)}-${s.x1.toFixed(1)}`)
    if (Math.abs(s.x0 - a.x0) > SAME_PX || Math.abs(s.x1 - a.x1) > SAME_PX) off.push(`${str(b['id'])} stream ${s.x0.toFixed(1)}-${s.x1.toFixed(1)} axis ${a.x0.toFixed(1)}-${a.x1.toFixed(1)}`)
    if (Math.abs(s.x1 - s.x0 - want) > SAME_PX) off.push(`${str(b['id'])} is ${(s.x1 - s.x0).toFixed(1)} px wide, not ${want.toFixed(1)}`)
  }
  if (breaks.length > 0) ctx.info(`${label} break x`, `stream and axis cut at the same x, ${want.toFixed(1)} px wide: ${xs.slice(0, 6).join(', ')}${xs.length > 6 ? ` and ${String(xs.length - 6)} more` : ''}`)
  if (off.length > 0) throw new Error(`${label}: ${off.join('; ')}`)

  // 3. Every wait a dashed gap with its label, and no dot inside a gap.
  const labels = records(d['labels'])
  const waitLabels = labels.filter((l) => l['kind'] === 'wait').map((l) => str(l['text']))
  const badLabels = waitLabels.filter((t) => !/^waited on you \d+(d|h|m|s)( \d+(h|m|s))?$/.test(t))
  const dotX = numbers(d['dotX'])
  const inside = waitGaps.flatMap((g) => dotX.filter((x) => x > num(g['x0']) + SAME_PX && x < num(g['x1']) - SAME_PX))
  ctx.info(
    `${label} wait gaps`,
    `${String(num(d['dashedSegments']))} dashed [5, 4] segments; ${String(waitLabels.length)} of ${String(waits)} "waited on you <dur>" labels shown at the whole view${str(d['playbackMode']) === 'long' ? ' (a long run labels its gaps once 12 h or less is in view)' : waitLabels.length < waits ? ' (the rest left out for room)' : ''}; ${String(inside.length)} dots inside a gap`,
  )
  if (num(d['dashedSegments']) !== waitGaps.length) throw new Error(`${label}: ${String(num(d['dashedSegments']))} dashed segments for ${String(waitGaps.length)} wait gaps`)
  if (badLabels.length > 0) throw new Error(`${label}: a wait label reads otherwise`)
  if (inside.length > 0) throw new Error(`${label}: ${String(inside.length)} dots inside a wait gap`)
  if (str(d['playbackMode']) === 'short' && waitLabels.length !== waits) throw new Error(`${label}: a short run left out a wait label`)
  return d
}

/** Hover, wheel zoom, drag and Left/Right on one open run. */
async function checkMotion(ctx: CheckContext, label: string, d: Record<string, unknown>, shotName: string | null): Promise<void> {
  const seqs = numbers(d['dotSeq'])
  const us = numbers(d['dotU'])
  const dotX = numbers(d['dotX'])
  let p = await page(ctx)
  const st0 = p.state
  if (st0 === null) throw new Error(`${label}: the river wrote no state`)
  const { plot } = st0
  // The pointer lands on whole px: place it there, and reckon from where it landed.
  const toPage = (x: number, y: number): { x: number; y: number } => ({ x: Math.round(p.rect.left + x), y: Math.round(p.rect.top + y) })
  const uAt = (st: RiverState, x: number): number => st.view.startU + ((x - st.plot.left) / st.plot.width) * (st.view.endU - st.view.startU)

  // Hover: a dot with room either side, so the pointer can only mean it.
  const lonely = dotX.findIndex((x, i) => i > 0 && x - (dotX[i - 1] ?? -1e9) > 16 && (dotX[i + 1] ?? 1e9) - x > 16)
  if (lonely < 0) throw new Error(`${label}: no dot stands apart enough to hover`)
  const at = toPage(dotX[lonely] ?? 0, plot.y0)
  await ctx.page.mouse.move(at.x, at.y)
  p = await until(ctx, `${label}: hovering a dot showed no card`, (q) => q.tooltip !== null && q.state?.hovered !== null)
  const tip = p.tooltip ?? {}
  const want = seqs[lonely] ?? -1
  const ok = {
    ring: p.state?.hoverRings === 1,
    number: tip['step'] === `#${String(want)}`,
    tool: /^(Read|Command|Edit|Web|Sub-agent|Other)$/.test(tip['category'] ?? ''),
    time: /^[A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d$/.test(tip['time'] ?? ''),
    'est. $': /^est\. (\$|<\$|—)/.test(tip['cost'] ?? ''),
    tokens: /(tok|tokens unmeasured)$/.test(tip['tokens'] ?? ''),
    summary: (tip['summary'] ?? '').length > 0,
  }
  ctx.info(`${label} hover`, `step #${String(want)}: ${Object.entries(ok).map(([k, v]) => `${k} ${v ? 'shown' : 'MISSING'}`).join(', ')}; card kind ${tip['kind'] ?? ''}`)
  if (Object.values(ok).some((v) => !v)) throw new Error(`${label}: the hover ring or the step card is wrong`)
  if (shotName !== null) await ctx.screenshot(`${shotName}-hover`)

  // Zoom about the pointer, on a break when there is one, so the break widens across the squeezed axis.
  const firstBreak = st0.breakXs[0]
  const zp = toPage(firstBreak !== undefined ? (firstBreak.stream[0] + firstBreak.stream[1]) / 2 : plot.left + plot.width * 0.4, plot.y0 + 30)
  const zx = zp.x - p.rect.left
  await ctx.page.mouse.move(zp.x, zp.y)
  const before = (await page(ctx)).state ?? st0
  await ctx.page.mouse.wheel(0, -600)
  p = await until(ctx, `${label}: the wheel did not zoom`, (q) => (q.state?.view.endU ?? 1) - (q.state?.view.startU ?? 0) < 0.99)
  await sleep(150)
  p = await page(ctx)
  const zoomedIn = p.state ?? before
  const span = zoomedIn.view.endU - zoomedIn.view.startU
  const drift = Math.abs(uAt(zoomedIn, zx) - uAt(before, zx))
  let breakNote = 'no break in this run'
  if (firstBreak !== undefined) {
    const b = zoomedIn.breakXs.find((x) => x.stream[0] <= zx && x.stream[1] >= zx)
    const w0 = firstBreak.stream[1] - firstBreak.stream[0]
    const w1 = b === undefined ? Number.NaN : b.stream[1] - b.stream[0]
    breakNote = `the break under the pointer went from ${w0.toFixed(1)} to ${w1.toFixed(1)} px (want ${(w0 / span).toFixed(1)}), stream and axis ${b !== undefined && Math.abs(b.stream[0] - b.axis[0]) <= SAME_PX && Math.abs(b.stream[1] - b.axis[1]) <= SAME_PX ? 'still together' : 'APART'}`
    if (b === undefined || Math.abs(w1 - w0 / span) > 1 || Math.abs(b.stream[0] - b.axis[0]) > SAME_PX) throw new Error(`${label}: ${breakNote}`)
  }
  const driftPx = (drift / span) * plot.width
  ctx.info(`${label} zoom`, `span 1 to ${span.toFixed(4)}; the axis place under the pointer moved ${driftPx.toFixed(3)} px; ${breakNote}`)
  if (driftPx > 0.5) throw new Error(`${label}: the wheel did not zoom about the pointer`)

  // Drag: the view moves by the drag's share of the span, the other way.
  const room = (1 - zoomedIn.view.endU) > zoomedIn.view.startU ? 1 : -1
  const dragPx = 120 * room
  const from = toPage(plot.left + plot.width / 2, plot.y0 + 40)
  await ctx.page.mouse.move(from.x, from.y)
  await ctx.page.mouse.down()
  for (let i = 1; i <= 6; i += 1) await ctx.page.mouse.move(from.x - (dragPx * i) / 6, from.y)
  await ctx.page.mouse.up()
  await sleep(150)
  const pannedState = (await page(ctx)).state ?? zoomedIn
  const moved = pannedState.view.startU - zoomedIn.view.startU
  const expected = (dragPx / plot.width) * span
  const clamp = Math.min(1 - span, Math.max(0, zoomedIn.view.startU + expected)) - zoomedIn.view.startU
  ctx.info(`${label} drag`, `dragged ${String(-dragPx)} px; the view moved ${moved.toExponential(3)} of the axis, want ${clamp.toExponential(3)}; span kept ${Math.abs(pannedState.view.endU - pannedState.view.startU - span) < 1e-9 ? 'yes' : 'NO'}`)
  if (Math.abs(moved - clamp) > 1e-6 || Math.abs(pannedState.view.endU - pannedState.view.startU - span) > 1e-9) throw new Error(`${label}: dragging did not pan by the drag`)

  // Keys: Right from none picks the first step; Right and Left then move one step each way.
  await ctx.page.getByTestId('record-detail-slot').hover()
  await ctx.page.getByTestId('river-canvas').focus()
  const keyTo = async (key: string): Promise<number | null> => {
    await ctx.page.keyboard.press(key)
    await sleep(60)
    return (await page(ctx)).state?.selectedSequence ?? null
  }
  const got = [await keyTo('ArrowRight'), await keyTo('ArrowRight'), await keyTo('ArrowRight'), await keyTo('ArrowLeft')]
  const wantKeys = [seqs[0], seqs[1], seqs[2], seqs[1]].map((n) => n ?? null)
  ctx.info(`${label} keys`, `Right, Right, Right, Left selected steps ${got.map((n) => (n === null ? '—' : `#${String(n)}`)).join(', ')}; want ${wantKeys.map((n) => `#${String(n)}`).join(', ')}`)
  if (JSON.stringify(got) !== JSON.stringify(wantKeys)) throw new Error(`${label}: Left and Right did not move the selection one step`)
  const sel = (await page(ctx)).state
  const selU = us[1] ?? 0
  if (sel !== null && (selU < sel.view.startU || selU > sel.view.endU)) throw new Error(`${label}: the selected step is out of view`)
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info('data', spec ? 'the spec dataset corpus, with two river-check runs, written into the profile' : 'your logs, from the profile the last scan --cold left')
  const stream = new Stream(ctx)

  await openReadouts(ctx, 'record-readout')
  await ctx.step('the launch scan finishes', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
  })

  const rows: Row[] = await ctx.step('the index lists every run', async () => {
    const from = (await marksFrom(ctx, 'runs:record-rows', 0)).length
    await ctx.page.getByTestId('record-rows').click()
    const deadline = Date.now() + ctx.timeoutSeconds * 1000
    for (;;) {
      const [mark] = await marksFrom(ctx, 'runs:record-rows', from)
      if (mark !== undefined) {
        const list = rowsOf(mark)
        ctx.info('runs', String(list.length))
        return list
      }
      if (Date.now() > deadline) throw new Error('No rows came')
      await sleep(100)
    }
  })
  const bySteps = [...rows].filter((r) => !r.runId.includes(hex4(EXTRA_RUNS.noTools)) && !r.runId.includes(hex4(EXTRA_RUNS.unmeasured))).sort((a, b) => num(a.figures['steps']) - num(b.figures['steps']))
  const median = bySteps[Math.floor(bySteps.length / 2)]
  if (median === undefined) throw new Error('No runs to pick')

  const medianFrame = await ctx.step('the median run: dots, waits and breaks against the reply', async () => {
    const { mark, ms } = await openRiver(ctx, median.runId)
    const p = await page(ctx)
    ctx.info('median by steps', `${median.runId}: river ${p.status}; legend ${p.legend.join(' · ')}`)
    if (p.legend.join('|') !== 'Read|Command|Edit|Web|Sub-agent start|Wait') throw new Error('The legend reads otherwise')
    return checkFrame(ctx, 'median', mark, ms)
  })

  if (!spec) {
    await ctx.step('the median run: zoom, pan, keys and hover', async () => {
      if (num(medianFrame['dots']) < 3) {
        ctx.info('median motion', 'fewer than three dots: nothing to move between')
        return
      }
      await checkMotion(ctx, 'median', medianFrame, null)
    })
    await ctx.step('a run with no tool calls shows the straight baseline and says so', async () => {
      const none = rows.find((r) => num(r.figures['steps']) === 0)
      if (none === undefined) {
        ctx.info('no tool calls', 'none in this data')
        return
      }
      await checkEmpty(ctx, none.runId)
    })
    return
  }

  const manifest: Manifest = JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8'))
  const order = ['river-short', 'river-long']
  for (const r of [...manifest.rivers].sort((a, b) => order.indexOf(a.shape) - order.indexOf(b.shape))) {
    const shape = r.shape
    const id = `claude_code:${r.sessionId}`
    const frame = await ctx.step(`the ${shape} run: dots, waits and breaks against the reply`, async () => {
      const { mark, ms } = await openRiver(ctx, id)
      return checkFrame(ctx, shape, mark, ms)
    })
    if (shape === 'river-long') {
      await ctx.page.getByTestId('record-detail-slot').hover()
      await sleep(200)
      await ctx.screenshot('river-long')
      await ctx.step('the river-long run labels a wait once zoomed in to it', async () => {
        const gap = records(frame['waitGaps'])[0]
        if (gap === undefined) throw new Error('river-long drew no wait gap')
        const p = await page(ctx)
        const st = p.state
        if (st === null) throw new Error('river-long wrote no state')
        const x = Math.round(p.rect.left + (num(gap['x0']) + num(gap['x1'])) / 2)
        await ctx.page.mouse.move(x, Math.round(p.rect.top + st.plot.y0 + 30))
        let q = p
        for (let i = 0; i < 12 && (q.state?.labels ?? 0) === 0; i += 1) {
          await ctx.page.mouse.wheel(0, -400)
          await sleep(120)
          q = await page(ctx)
        }
        const span = (q.state?.view.endU ?? 1) - (q.state?.view.startU ?? 0)
        ctx.info('river-long labels zoomed in', `${String(q.state?.labels ?? 0)} labels at span ${span.toFixed(4)}`)
        if ((q.state?.labels ?? 0) === 0) throw new Error('Zooming in to a wait on the long run shows no label')
        await ctx.page.getByTestId('record-detail-slot').hover()
        await sleep(200)
        await ctx.screenshot('river-long-zoomed')
      })
    }
    if (shape === 'river-short') {
      await ctx.step('screenshot the river-short run', async () => {
        // The pointer rests on the empty detail panel, away from every tooltip.
        await ctx.page.getByTestId('record-detail-slot').hover()
        await sleep(200)
        await ctx.screenshot('river-short')
      })
      await ctx.step('the river-short run: zoom, pan, keys and hover', async () => {
        await checkMotion(ctx, shape, frame, 'river-short')
      })
    }
  }

  await ctx.step('a run with no tool calls shows the straight baseline and says so', async () => {
    await checkEmpty(ctx, extraRunId(EXTRA_RUNS.noTools))
  })

  await ctx.step('a step with unmeasured tokens draws at 2.5 px', async () => {
    const { mark } = await openRiver(ctx, extraRunId(EXTRA_RUNS.unmeasured))
    const d = mark.detail
    const r = numbers(d['unmeasuredR'])
    ctx.info('unmeasured', `${String(num(d['dots']))} dots, ${String(num(d['unmeasured']))} with unmeasured tokens, drawn at ${r.map((x) => `${x.toFixed(1)} px`).join(', ') || 'nothing'}`)
    if (r.length === 0 || r.some((x) => Math.abs(x - UNMEASURED_PX) > 1e-6)) throw new Error('An unmeasured step is not drawn at 2.5 px')
  })
}

async function checkEmpty(ctx: CheckContext, runId: string): Promise<void> {
  const { mark } = await openRiver(ctx, runId)
  const d = mark.detail
  const p = await until(ctx, 'the empty run never said so', (q) => q.status === 'empty')
  ctx.info('no tool calls', `${runId}: ${String(num(d['dots']))} dots, ${String(num(d['segments']))} stream segment, ${String(num(d['dashedSegments']))} dashed; the band reads "${p.empty}"`)
  if (num(d['dots']) !== 0 || num(d['segments']) !== 1 || p.empty !== 'No tool calls recorded in this run') throw new Error('The run with no tool calls does not show the straight baseline and its words')
  await ctx.screenshot('river-no-tool-calls')
}

export default defineCheck({
  description: 'The river on the record page: dots, waits and breaks against getRecordView, one x per break on stream and axis, zoom, pan, keys, hover card. --spec-dataset adds the river runs, an empty run, an unmeasured step and screenshots.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
