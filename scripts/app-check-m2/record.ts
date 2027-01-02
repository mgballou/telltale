/// <reference lib="dom" />
// `record`: the record page's frame in the built app. Its header and stats strip are held
// against the `getRecordView` reply the page drew from.
//
//   node scripts/app-check.mjs scan --cold --timeout 300            once, to leave your profile
//   node scripts/app-check.mjs record --timeout 300                 your logs, from that profile
//   node scripts/app-check.mjs record --spec-dataset --timeout 300  the spec dataset corpus
//
// A person opens a run through ⌘K and Enter. ⌘K is not built yet, so the check
// opens each run by setting `#/run/<id>`, as Enter will. On either profile it:
//
// 1. opens the median run by steps and matches every header field and strip cell against the
//    reply, and the reply's counts against the run's index row. `runs:record-page` holds the raw
//    reply: the view's `run` and `statsStrip`, or the index row of a missing file. This check
//    writes the expected text from those fields with the app's formatters (`usage-format.ts` for
//    est. $ and tokens, `time-format.ts` for counts, durations and dates); the page's own reading
//    (`figuresOfView`, `figuresOfRow`) never supplies an expected value;
// 2. checks that est. $ is the strip's first cell, and that a short run shows Read, Command, Edit
//    and Web, each showing its tokens on hover, or that a long run shows Active and Tokens, with
//    every token on hover;
// 3. opens a run with no price, a run with a partial price, and a run with a partial price
//    because a session has no token usage, if the data has them: the spec dataset gets one
//    of each from three runs this check adds (a model with no price; the same run with priced
//    sub-agents; and a priced run with one sub-agent cut to its prompt);
// 4. reads the breadcrumb, and clicks `All projects` back to the Index;
// 5. with `--spec-dataset`, moves a corpus run's file aside: the page opens from the index row and
//    the river band says the file is gone (the corpus is the check's own scratch copy; it never
//    moves a file of yours);
// 6. searches the page for `plan` and `%`, leaving out your own words (title, project, labels);
// 7. screenshots the spec dataset's short and long river runs to look at.
//
// It prints field names, counts, kinds, ids and times: never a title, project, model, label or path.

import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { costText, TOKENS_UNMEASURED, tokensExact, tokensShort, tokensText } from '../../apps/runs/src/lib/usage-format.ts'
import { countText, dateSpanText, durationText, waitsText } from '../../apps/runs/src/lib/time-format.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, noUnreachableWsl, num, openReadouts, seedWarmProfile, sleep, SOURCES_CONFIG, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import type { Manifest } from './corpus.ts'
import { MANIFEST, ROOT_OF, runFiles, templateOf } from './corpus.ts'

/** The package's `CostEstimate`, as the formatter takes it (agent-logs does not resolve from this folder). */
type CostEstimate = Parameters<typeof costText>[0]

const TOOLS = ['Read', 'Command', 'Edit', 'Web'] as const
const RUNNER_TEXT: Readonly<Record<string, string>> = { claude_code: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }
const SHORT_WALL_MS = 4 * 3_600_000
const SHORT_STEPS = 300

/** The three runs the check adds to the spec dataset, by their run number in the corpus's id scheme. */
export const PRICE_RUNS = { none: 0x3ffe, partial: 0x3ffd, unmeasured: 0x3ffc } as const
const PRICE_SOURCE = 'price-check'
const NO_PRICE_MODEL = 'fictional-model-9'
/** The template's main model, which has a price. */
const PRICED_MODEL = 'claude-opus-5'
/** The template's sub-agent whose log the partly unmeasured run cuts to its prompt. */
const EMPTY_SUB_AGENT = 'agent-a0000000000000102.jsonl'
const hex4 = (n: number): string => n.toString(16).padStart(4, '0')
export const priceRunId = (n: number): string => `claude_code:00000000-0000-${hex4(n)}-8000-000000000101`

/** True when a cost's reasons name something other than a model with no rate: a session with no token usage. */
const hasUnmeasuredPart = (cost: Record<string, unknown>): boolean =>
  typeof cost['why'] === 'string' && cost['why'].split('; ').some((reason) => !reason.startsWith('no published rate for '))

/**
 * Three Claude Code runs in their own source: one whose every call uses a model with no price;
 * one whose main session does while its sub-agents use a priced model, so its sum is partial;
 * and one priced throughout but for a sub-agent whose log holds only its prompt, so that session
 * is unmeasured and the run reads `$X+ (1 unpriced)`.
 */
export function addPriceRuns(profile: string): void {
  const root = join(profile, 'corpus', PRICE_SOURCE, ROOT_OF.claude_code)
  const template = templateOf('claude_code')
  const base = { runner: 'claude_code', source: PRICE_SOURCE, project: 'docs-site', model: NO_PRICE_MODEL, startedAt: Date.UTC(2026, 10, 19, 10), tokenScale: 1 } as const
  const unmeasured = runFiles({ ...base, model: PRICED_MODEL, subAgents: true }, PRICE_RUNS.unmeasured, template).map((f) =>
    f.path.endsWith(EMPTY_SUB_AGENT) ? { ...f, text: `${f.text.split('\n')[0] ?? ''}\n` } : f,
  )
  const files = [...runFiles({ ...base, subAgents: false }, PRICE_RUNS.none, template), ...runFiles({ ...base, subAgents: true }, PRICE_RUNS.partial, template), ...unmeasured]
  for (const f of files) {
    const target = join(root, f.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, f.text)
  }
  const configPath = join(profile, 'config', SOURCES_CONFIG)
  const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!isRecord(config) || !Array.isArray(config['sources'])) throw new Error('The corpus wrote no source list')
  const sources: unknown[] = [...config['sources'], { id: 'src-price-check', rootPath: root, runner: 'claude_code', label: PRICE_SOURCE, host: { kind: 'windows' }, addedAt: Date.now(), lastScannedAt: null }]
  writeFileSync(configPath, `${JSON.stringify({ ...config, sources }, null, 2)}\n`)
}

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--spec-dataset')) {
    prepareCorpusProfile(profile, ['--spec-dataset'])
    addPriceRuns(profile)
  } else seedWarmProfile(profile, ['--warm'])
}

export interface Row {
  readonly runId: string
  readonly path: string
  readonly wallMs: number
  readonly figures: Record<string, unknown>
}

export function rowsOf(mark: Mark | undefined): Row[] {
  const rows = mark?.detail['rows']
  if (!Array.isArray(rows)) return []
  return rows.filter(isRecord).map((r) => ({
    runId: str(r['runId']),
    path: str(r['path']),
    wallMs: num(r['wallMs']),
    figures: { steps: r['steps'], subAgents: r['subAgents'], turns: r['turns'], waits: r['waits'], tokens: r['tokens'], cost: r['cost'] },
  }))
}

/** What the page shows: each header field, each strip cell, the breadcrumb and the river band's note. */
interface PageText {
  readonly state: string
  readonly mode: string
  readonly fields: Record<string, string>
  readonly cells: readonly { readonly label: string; readonly value: string; readonly note: string }[]
  readonly crumbs: readonly string[]
  readonly missing: string
  readonly titleTag: string
  /** Matches of /plan|%/i in the page, with your own words (title, crumbs, source, model) left out. */
  readonly planOrPercent: number
}

function readPage(): PageText {
  const root = document.querySelector<HTMLElement>('[data-testid="screen-record"]')
  const fields: Record<string, string> = {}
  for (const el of document.querySelectorAll<HTMLElement>('[data-testid="record-header"] [data-field]')) fields[el.dataset['field'] ?? ''] = el.textContent.trim()
  const cells = [...document.querySelectorAll<HTMLElement>('[data-testid="stat-cell"]')].map((c) => ({
    label: c.dataset['label'] ?? '',
    value: c.querySelector('[data-slot="value"]')?.textContent.trim() ?? '',
    note: c.querySelector('[data-slot="note"]')?.textContent.trim() ?? '',
  }))
  const nav = document.querySelector('nav[aria-label="Breadcrumb"]')
  const crumbs = [...(nav?.querySelectorAll('li:not([aria-hidden])') ?? [])].map((li) => li.textContent.trim())
  const copy = document.body.cloneNode(true)
  let planOrPercent = -1
  if (copy instanceof HTMLElement) {
    for (const el of copy.querySelectorAll('[data-testid="record-title"], nav[aria-label="Breadcrumb"], [data-field="source"], [data-field="model"], [data-testid="tooltip"]')) el.remove()
    planOrPercent = (copy.textContent.match(/plan|%/gi) ?? []).length
  }
  return {
    state: root?.dataset['state'] ?? '',
    mode: root?.dataset['mode'] ?? '',
    fields,
    cells,
    crumbs,
    missing: document.querySelector('[data-testid="record-missing"]')?.textContent.trim() ?? '',
    titleTag: document.querySelector('[data-testid="record-title"]')?.tagName ?? '',
    planOrPercent,
  }
}

/** Sets `#/run/<id>` and waits for the page to settle on it; returns its `runs:record-page` mark. */
async function openRun(ctx: CheckContext, runId: string): Promise<{ readonly mark: Mark; readonly ms: number }> {
  const hash = `#/run/${encodeURIComponent(runId)}`
  // The same hash again would change nothing: leave for the Index first, so the page opens anew.
  if ((await ctx.page.evaluate(() => window.location.hash)) === hash) {
    await ctx.page.evaluate("window.location.hash = '#/'")
    await ctx.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="app-shell"]')?.dataset['screen'] === 'index', undefined, { timeout: 10_000 })
  }
  const from = (await marksFrom(ctx, 'runs:record-page', 0)).length
  const t0 = Date.now()
  await ctx.page.evaluate(`window.location.hash = ${JSON.stringify(hash)}`)
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const mark = (await marksFrom(ctx, 'runs:record-page', from)).find((m) => m.detail['runId'] === runId)
    if (mark !== undefined) return { mark, ms: Date.now() - t0 }
    if (Date.now() > deadline) throw new Error(`The record page never settled on ${runId}`)
    await sleep(100)
  }
}

const plural = (n: number, one: string, many: string): string => `${countText(n)} ${n === 1 ? one : many}`

/**
 * The reply's figures, read here from the raw reply the mark holds: the view's `run` and
 * `statsStrip`, or the index row of a missing file. The page's own reading (`figuresOfView`,
 * `figuresOfRow`) never reaches the check, so a field it reads wrong shows as a difference.
 */
interface Expected {
  readonly title: string
  readonly primaryModel: string
  readonly runner: string
  readonly sourceLabel: string
  readonly startedAt: number
  readonly endedAt: number
  readonly wallDuration: number
  readonly activeDuration: number
  readonly stepCount: number
  readonly subAgentCount: number
  readonly turnCount: number
  readonly waitCount: number
  readonly totalWaitDuration: number
  readonly tokensTotal: number
  /** Why the log gives no usage; null when it does. */
  readonly unmeasuredTokens: string | null
  readonly cost: CostEstimate
  readonly toolCounts: Record<string, unknown>
  /** Null when the file is gone: the index keeps no tokens per tool. */
  readonly toolTokens: Record<string, unknown> | null
  readonly mode: string
  readonly projectName: string
}

/** The figures `getRecordView`'s `run` and `statsStrip` both carry; the reply must agree with itself. */
const SHARED = ['costEstimate', 'stepCount', 'toolCounts', 'subAgentCount', 'waitCount', 'totalWaitDuration', 'turnCount', 'activeDuration', 'tokensTotal'] as const

const recordAt = (o: Record<string, unknown>, key: string): Record<string, unknown> => {
  const v = o[key]
  if (!isRecord(v)) throw new Error(`The page mark holds no ${key}`)
  return v
}

const whyUnmeasured = (tokens: unknown): string | null => (isRecord(tokens) && tokens['kind'] === 'unmeasured' ? str(tokens['why']) : null)

function costOfRaw(o: Record<string, unknown>): CostEstimate {
  const cost = recordAt(o, 'costEstimate')
  if (typeof cost['kind'] !== 'string') throw new Error('The page mark holds no cost kind')
  // A CostEstimate as the reader sent it; costText reads only its kind and sums.
  return cost as unknown as CostEstimate
}

/** Short or long by the reader's rule: at most 4 h of wall or 300 steps is short. */
const modeFor = (wallMs: number, steps: number): string => (wallMs <= SHORT_WALL_MS || steps <= SHORT_STEPS ? 'short' : 'long')

function expectedOf(mark: Mark): Expected {
  const d = mark.detail
  if (d['state'] === 'missing') {
    const row = recordAt(d, 'row')
    return {
      title: str(row['title']),
      primaryModel: str(row['primaryModel']),
      runner: str(row['runner']),
      sourceLabel: str(row['sourceLabel']),
      startedAt: num(row['startedAt']),
      endedAt: num(row['endedAt']),
      wallDuration: num(row['wallDuration']),
      activeDuration: num(row['activeDuration']),
      stepCount: num(row['stepCount']),
      subAgentCount: num(row['subAgentCount']),
      turnCount: num(row['turnCount']),
      waitCount: num(row['waitCount']),
      totalWaitDuration: num(row['totalWaitDuration']),
      tokensTotal: num(row['tokensTotal']),
      unmeasuredTokens: whyUnmeasured(row['unmeasuredTokens']),
      cost: costOfRaw(row),
      toolCounts: recordAt(row, 'toolCounts'),
      toolTokens: null,
      mode: modeFor(num(row['wallDuration']), num(row['stepCount'])),
      projectName: str(row['projectName']),
    }
  }
  const run = recordAt(d, 'run')
  const s = recordAt(d, 'statsStrip')
  return {
    title: str(run['title']),
    primaryModel: str(run['primaryModel']),
    runner: str(run['runner']),
    sourceLabel: str(run['sourceLabel']),
    startedAt: num(run['startedAt']),
    endedAt: num(run['endedAt']),
    wallDuration: num(run['wallDuration']),
    activeDuration: num(s['activeDuration']),
    stepCount: num(s['stepCount']),
    subAgentCount: num(s['subAgentCount']),
    turnCount: num(s['turnCount']),
    waitCount: num(s['waitCount']),
    totalWaitDuration: num(s['totalWaitDuration']),
    tokensTotal: num(s['tokensTotal']),
    unmeasuredTokens: whyUnmeasured(run['tokens']),
    cost: costOfRaw(s),
    toolCounts: recordAt(s, 'toolCounts'),
    toolTokens: recordAt(s, 'toolTokens'),
    mode: str(d['playbackMode']),
    projectName: str(d['projectName']),
  }
}

/** The fields of SHARED on which the view's `run` and `statsStrip` differ; none for a missing file. */
function replyDisagrees(mark: Mark): string[] {
  if (mark.detail['state'] !== 'view') return []
  const run = recordAt(mark.detail, 'run')
  const s = recordAt(mark.detail, 'statsStrip')
  return SHARED.filter((k) => JSON.stringify(run[k]) !== JSON.stringify(s[k]))
}

/** Every header field and strip cell against the reply; returns [field, matched] in page order. */
function compare(page: PageText, mark: Mark, timeZone: string): [string, boolean][] {
  const e = expectedOf(mark)
  const cost = costText(e.cost)
  const note = e.cost.kind === 'unpriced' && cost.kind === 'none' ? 'unpriced' : cost.note
  const cell = (label: string): { value: string; note: string } | undefined => page.cells.find((c) => c.label === label)
  const out: [string, boolean][] = [
    ['est. $ (header)', page.fields['cost'] === cost.lead && (note === null ? page.fields['cost-note'] === undefined : page.fields['cost-note'] === `(${note})`)],
    ['est. $ (strip)', cell('Est. $')?.value === cost.value && (note === null ? cell('Est. $')?.note === '' : cell('Est. $')?.note === `(${note})`)],
    ['tokens', page.fields['tokens'] === (e.unmeasuredTokens === null ? tokensText(e.tokensTotal) : TOKENS_UNMEASURED)],
    ['model', page.fields['model'] === e.primaryModel],
    ['runner', page.fields['runner'] === RUNNER_TEXT[e.runner]],
    ['source label', page.fields['source'] === e.sourceLabel],
    ['dates', page.fields['dates'] === dateSpanText(e.startedAt, e.endedAt, timeZone)],
    ['wall', page.fields['wall'] === `wall ${durationText(e.wallDuration)}`],
    ['active', page.fields['active'] === `active ${durationText(e.activeDuration)}`],
    ['steps (header)', page.fields['steps'] === plural(e.stepCount, 'step', 'steps')],
    ['steps (strip)', cell('Steps')?.value === countText(e.stepCount)],
    ['sub-agents (header)', page.fields['sub-agents'] === plural(e.subAgentCount, 'sub-agent', 'sub-agents')],
    ['sub-agents (strip)', cell('Sub-agents')?.value === countText(e.subAgentCount)],
    ['turns (header)', page.fields['turns'] === plural(e.turnCount, 'turn', 'turns')],
    ['turns (strip)', cell('Turns')?.value === countText(e.turnCount)],
    ['waits', cell('Waits')?.value === waitsText(e.waitCount, e.totalWaitDuration)],
    ['mode', page.mode === e.mode],
  ]
  if (e.mode === 'short') for (const t of TOOLS) out.push([`${t} count`, cell(t)?.value === countText(num(e.toolCounts[t]))])
  else {
    out.push(['Active (strip)', cell('Active')?.value === durationText(e.activeDuration)])
    out.push(['Tokens (strip)', cell('Tokens')?.value === (e.unmeasuredTokens === null ? tokensShort(e.tokensTotal) : '—')])
  }
  const off = replyDisagrees(mark)
  if (off.length > 0) out.push([`the reply's run and statsStrip (${off.join(', ')})`, false])
  return out
}

function report(ctx: CheckContext, label: string, checks: readonly [string, boolean][]): void {
  ctx.info(label, checks.map(([field, ok]) => `${field} ${ok ? 'matched' : 'DIFFERS'}`).join('; '))
  const off = checks.filter(([, ok]) => !ok).map(([field]) => field)
  if (off.length > 0) throw new Error(`${label}: ${off.join(', ')} differ from the reply`)
}

/** The strip's order and its middle cells for the run's mode. */
async function checkStrip(ctx: CheckContext, label: string, page: PageText, mark: Mark): Promise<void> {
  const e = expectedOf(mark)
  const labels = page.cells.map((c) => c.label)
  if (labels[0] !== 'Est. $') throw new Error(`${label}: the strip's first cell is ${labels[0] ?? 'missing'}, not Est. $`)
  const want = ['Est. $', 'Steps', ...(e.mode === 'short' ? TOOLS : ['Active', 'Tokens']), 'Sub-agents', 'Turns', 'Waits']
  // Failures and limit stops follow, only where the run has some.
  const trouble = labels.slice(want.length)
  if (trouble.some((l) => l !== 'Failed' && l !== 'Limit stops')) throw new Error(`${label}: the strip ends ${trouble.join(', ')}`)
  if (JSON.stringify(labels.slice(0, want.length)) !== JSON.stringify(want)) throw new Error(`${label}: the strip reads ${labels.join(', ')}`)
  ctx.info(`${label} strip`, `${e.mode} run (page says ${page.mode}): ${labels.join(' · ')}`)
  /** Hovers a cell and returns its tooltip's text. */
  const tipOf = async (cellLabel: string): Promise<string> => {
    const cellEl = ctx.page.locator(`[data-testid="stat-cell"][data-label="${cellLabel}"]`)
    await cellEl.hover()
    // The card sits in a portal on <body>; the cell names it by aria-describedby once React has
    // drawn the card, so wait for the attribute rather than read it at once.
    await ctx.page.locator(`[data-testid="stat-cell"][data-label="${cellLabel}"][aria-describedby]`).waitFor({ timeout: 5000 })
    const tipId = await cellEl.getAttribute('aria-describedby')
    if (tipId === null) throw new Error(`${label}: hovering ${cellLabel} names no tooltip`)
    const tip = ctx.page.locator(`[role="tooltip"][id="${tipId}"]`)
    await tip.waitFor({ timeout: 5000 })
    return (await tip.textContent())?.trim() ?? ''
  }
  if (e.mode !== 'short') {
    if ((await tipOf('Tokens')) !== (e.unmeasuredTokens ?? tokensExact(e.tokensTotal))) throw new Error(`${label}: hovering Tokens shows a tooltip that is not every token`)
    await ctx.page.mouse.move(2, 300)
    ctx.info(`${label} Tokens tooltip`, 'shows every token, as the reply counts them')
    return
  }
  const hovered: string[] = []
  for (const t of TOOLS) {
    const why = whyUnmeasured(e.toolTokens?.[t])
    const expected = e.toolTokens === null ? 'tokens per tool need the log file' : why === null ? tokensText(num(e.toolTokens[t])) : `${TOKENS_UNMEASURED}: ${why}`
    if ((await tipOf(t)) !== expected) throw new Error(`${label}: hovering ${t} shows a tooltip that is not its tokens`)
    hovered.push(t)
  }
  await ctx.page.mouse.move(2, 300)
  ctx.info(`${label} tool tooltips`, `${hovered.join(', ')}: ${e.toolTokens === null ? 'each says tokens per tool need the log file' : "each shows that tool's tokens"}`)
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info('data', spec ? 'the spec dataset corpus, with three price-check runs, written into the profile' : 'your logs, from the profile the last scan --cold left')
  ctx.info('how a run opens', 'by setting #/run/<id>: ⌘K and Enter are not built yet')
  const stream = new Stream(ctx)

  await openReadouts(ctx, 'record-readout')
  await ctx.step('the launch scan finishes', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
    await noUnreachableWsl(ctx)
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
  })

  const rows = await ctx.step('the index lists every run', async () => {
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
  const rowOf = new Map(rows.map((r) => [r.runId, r]))
  const costOf = (r: Row): Record<string, unknown> => (isRecord(r.figures['cost']) ? r.figures['cost'] : {})

  const bySteps = [...rows].sort((a, b) => num(a.figures['steps']) - num(b.figures['steps']))
  const median = bySteps[Math.floor(bySteps.length / 2)]
  if (median === undefined) throw new Error('No runs to pick')

  // The page writes dates in its own zone, which need not be this process's. Never printed.
  const zone = await ctx.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)

  /** Opens a run, prints its time and mode, and returns the page and its mark. */
  const open = async (label: string, runId: string): Promise<{ page: PageText; mark: Mark }> => {
    const { mark, ms } = await openRun(ctx, runId)
    await ctx.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    const page = await ctx.page.evaluate(readPage)
    ctx.info(label, `${runId}: ${page.state}, ${page.mode} mode, settled ${String(ms)} ms after the hash changed`)
    return { page, mark }
  }

  const opened = await ctx.step('the median run opens; every header field and strip cell matches its getRecordView reply', async () => {
    const { page, mark } = await open('median by steps', median.runId)
    if (page.state !== 'view') throw new Error(`The median run opened as ${page.state} (${str(mark.detail['errorKind'])})`)
    if (page.titleTag !== 'H1') throw new Error(`The title is a ${page.titleTag}, not an h1`)
    report(ctx, 'median run fields', compare(page, mark, zone))
    ctx.info('median run reply', `run and statsStrip agree on ${String(SHARED.length - replyDisagrees(mark).length)} of ${String(SHARED.length)} shared fields`)
    const e = expectedOf(mark)
    const reply = { steps: e.stepCount, subAgents: e.subAgentCount, turns: e.turnCount, waits: e.waitCount, tokens: e.tokensTotal, cost: e.cost }
    const index = median.figures
    const same = Object.keys(index).filter((k) => JSON.stringify(reply[k as keyof typeof reply]) === JSON.stringify(index[k]))
    if (same.length !== Object.keys(index).length) throw new Error('The reply differs from the run\'s index row')
    ctx.info('median run vs index row', `${same.join(', ')} matched`)
    await checkStrip(ctx, 'median run', page, mark)
    await ctx.screenshot(spec ? 'record-median-spec' : 'record-median')
    return mark
  })

  await ctx.step('the breadcrumb reads All projects › project › title, and All projects returns to the Index', async () => {
    // Still on the median run from the step before.
    const mark = opened
    const page = await ctx.page.evaluate(readPage)
    const e = expectedOf(mark)
    const want = ['All projects', e.projectName, e.title.trim() || 'Untitled session']
    const crumbsOk = JSON.stringify(page.crumbs) === JSON.stringify(want)
    ctx.info('breadcrumb', `${String(page.crumbs.length)} segments; first is All projects ${page.crumbs[0] === 'All projects' ? 'yes' : 'no'}; project ${page.crumbs[1] === want[1] ? 'matched' : 'DIFFERS'}; title ${page.crumbs[2] === want[2] ? 'matched' : 'DIFFERS'}`)
    if (!crumbsOk) throw new Error('The breadcrumb differs from All projects › project › title')
    await ctx.page.locator('nav[aria-label="Breadcrumb"] button', { hasText: 'All projects' }).click()
    await ctx.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="app-shell"]')?.dataset['screen'] === 'index', undefined, { timeout: 10_000 })
    ctx.info('All projects', `went to ${await ctx.page.evaluate(() => window.location.hash)}`)
  })

  await ctx.step('a long run shows Active and Tokens in place of the tool counts', async () => {
    const long = bySteps.find((r) => num(r.figures['steps']) > SHORT_STEPS && r.wallMs > SHORT_WALL_MS)
    if (long === undefined) {
      ctx.info('long run', 'none in this data')
      return
    }
    const { page, mark } = await open('long run (fewest steps)', long.runId)
    if (page.state !== 'view') throw new Error(`The long run opened as ${page.state}`)
    report(ctx, 'long run fields', compare(page, mark, zone))
    await checkStrip(ctx, 'long run', page, mark)
  })

  await ctx.step('a run with no price reads est. —, and a partial one or one with an unmeasured session $X+ (N unpriced), in the header and the strip', async () => {
    const isPartial = (r: Row): boolean => costOf(r)['partialDollars'] !== undefined
    const none = spec ? rowOf.get(priceRunId(PRICE_RUNS.none)) : rows.find((r) => costOf(r)['kind'] !== 'priced' && !isPartial(r))
    const partial = spec ? rowOf.get(priceRunId(PRICE_RUNS.partial)) : rows.find((r) => isPartial(r) && !hasUnmeasuredPart(costOf(r)))
    // On your logs, a run whose only gap is a session with no usage, if there is one.
    const unpricedModelCount = (r: Row): number => {
      const models = costOf(r)['unpricedModels']
      return Array.isArray(models) ? models.length : 0
    }
    const unmeasuredOnly = (r: Row): boolean => isPartial(r) && hasUnmeasuredPart(costOf(r)) && unpricedModelCount(r) === 0
    const unmeasured = spec ? rowOf.get(priceRunId(PRICE_RUNS.unmeasured)) : (rows.find(unmeasuredOnly) ?? rows.find((r) => isPartial(r) && hasUnmeasuredPart(costOf(r))))
    const kinds = (want: string): number => rows.filter((r) => costOf(r)['kind'] === want).length
    ctx.info(
      'runs by price',
      `${String(kinds('priced'))} priced, ${String(rows.filter((r) => costOf(r)['kind'] !== 'priced' && !isPartial(r)).length)} with no price (${String(kinds('unmeasured'))} unmeasured), ${String(rows.filter(isPartial).length)} partial, of which ${String(rows.filter((r) => isPartial(r) && hasUnmeasuredPart(costOf(r))).length)} have a session with no token usage (${String(rows.filter(unmeasuredOnly).length)} with no model unpriced)`,
    )
    if (spec && (none === undefined || partial === undefined || unmeasured === undefined)) throw new Error('The index lacks the three price-check runs')
    if (unmeasured !== undefined) {
      const c = costOf(unmeasured)
      const n = num(c['totalRunCount']) - num(c['pricedRunCount'])
      ctx.info('partly unmeasured run', `${unmeasured.runId}: index row kind ${str(c['kind'])}, dollars ${c['partialDollars'] === undefined ? 'absent' : 'present'}, N ${String(n)} of ${String(num(c['totalRunCount']))} sessions, ${String(Array.isArray(c['unpricedModels']) ? c['unpricedModels'].length : 0)} models with no price`)
      if (spec && (n !== 1 || !Array.isArray(c['unpricedModels']) || c['unpricedModels'].length !== 0)) throw new Error('The partly unmeasured run should leave out one session, and no model')
    }
    for (const [label, row] of [
      ['no price', none],
      ['partial price', partial],
      ['partly unmeasured', unmeasured],
    ] as const) {
      if (row === undefined) {
        ctx.info(label, 'none in this data')
        continue
      }
      const { page, mark } = await open(label, row.runId)
      if (page.state !== 'view') throw new Error(`The ${label} run opened as ${page.state}`)
      const cost = costText(expectedOf(mark).cost)
      const header = `${page.fields['cost'] ?? ''}${page.fields['cost-note'] === undefined ? '' : ` ${page.fields['cost-note']}`}`
      const est = page.cells.find((c) => c.label === 'Est. $')
      const strip = `${est?.value ?? ''}${est?.note ? ` ${est.note}` : ''}`
      const shape = label === 'no price' ? /^Est\. — \((unpriced|unmeasured)\)$/ : /^Est\. \$[\d,.]+\+ \(\d+ unpriced\)$/
      const stripShape = label === 'no price' ? /^Est\. — \((unpriced|unmeasured)\)$/ : /^\$[\d,.]+\+ \(\d+ unpriced\)$/
      const zero = /\$0(?![.,]\d*[1-9])/.test(`${header} ${strip}`)
      ctx.info(label, `cost kind ${cost.kind}; header reads ${label === 'no price' ? header : header.replace(/\d[\d,.]*/g, 'X').replace(/\(X /, '(N ')}; strip reads ${label === 'no price' ? strip : strip.replace(/\d[\d,.]*/g, 'X').replace(/\(X /, '(N ')}; $0 shown ${zero ? 'yes' : 'no'}`)
      if (!shape.test(header) || !stripShape.test(strip) || zero) throw new Error(`The ${label} run's est. $ reads wrong`)
      report(ctx, `${label} fields`, compare(page, mark, zone))
      await ctx.screenshot(`record-${label.replace(' ', '-')}${spec ? '-spec' : ''}`)
    }
  })

  await ctx.step('no text on the record page matches plan or %', async () => {
    const { page } = await open('search page', median.runId)
    ctx.info('plan or %', `${String(page.planOrPercent)} matches outside your own words`)
    if (page.planOrPercent !== 0) throw new Error(`${String(page.planOrPercent)} matches of plan or % on the record page`)
  })

  if (spec) {
    const manifest: Manifest = JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8'))

    await ctx.step('a run whose file is moved aside opens from its index row; the river band says the file is gone', async () => {
      const inside = (p: string): boolean => p.toLowerCase().startsWith(join(ctx.profile, 'corpus').toLowerCase())
      const rivers = new Set(manifest.rivers.map((r) => `claude_code:${r.sessionId}`))
      const target = rows.find((r) => r.runId.startsWith('claude_code:') && !rivers.has(r.runId) && inside(r.path) && !r.path.includes(PRICE_SOURCE))
      if (target === undefined) throw new Error('No corpus run to move aside')
      renameSync(target.path, `${target.path}.aside`)
      try {
        const { page, mark } = await open('moved aside', target.runId)
        if (page.state !== 'missing' || mark.detail['state'] !== 'missing') throw new Error(`The moved run opened as ${page.state}`)
        report(ctx, 'moved-aside fields (from the index row)', compare(page, mark, zone))
        const e = expectedOf(mark)
        const index = target.figures
        const fromRow = e.stepCount === num(index['steps']) && e.tokensTotal === num(index['tokens']) && JSON.stringify(e.cost) === JSON.stringify(index['cost'])
        if (!fromRow) throw new Error('The moved run\'s figures differ from its index row')
        await checkStrip(ctx, 'moved aside', page, mark)
        ctx.info('river band', page.missing.toLowerCase().startsWith('log file missing') ? 'says log file missing' : 'says nothing of the file')
        if (!page.missing.toLowerCase().startsWith('log file missing')) throw new Error('The river band does not say the file is gone')
        await ctx.screenshot('record-missing-spec')
      } finally {
        renameSync(`${target.path}.aside`, target.path)
      }
    })

    for (const r of manifest.rivers) {
      await ctx.step(`screenshot the ${r.shape} run`, async () => {
        const { page, mark } = await open(r.shape, `claude_code:${r.sessionId}`)
        if (page.state !== 'view') throw new Error(`${r.shape} opened as ${page.state}`)
        report(ctx, `${r.shape} fields`, compare(page, mark, zone))
        await checkStrip(ctx, r.shape, page, mark)
        await ctx.page.mouse.move(2, 300)
        await sleep(300)
        await ctx.screenshot(`record-${r.shape}`)
      })
    }
  }
}

export default defineCheck({
  description: 'The record page: header and stats strip against getRecordView, est. $ first, tool tooltips, prices, breadcrumb, no plan or %. --spec-dataset adds the moved-aside file and the river screenshots.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
