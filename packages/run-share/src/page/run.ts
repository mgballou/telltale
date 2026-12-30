/** The page a link opens: what one run did, for someone who was not there. */

import type { SharedCost, SharedStep, ShareSummary } from '../format.js'
import { documentOf } from './document.js'
import { costText, countOf, countText, dayText, durationText, momentText, stepText, totalText } from './figures.js'
import type { Markup } from './html.js'
import { html } from './html.js'
import { laneName, timelineOf } from './timeline.js'

const RUNNERS: Readonly<Record<ShareSummary['runner'], string>> = { claude_code: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }

const LONGEST = 8
/** Failed steps named in a table of their own. The list of every step marks the rest. */
const FAILURES = 12
/** Steps the page lists. The JSON has every one. */
const LISTED = 500

export interface RunPage {
  readonly summary: ShareSummary
  /** Null before the run is sent: the server sets the date. */
  readonly expiresAt: Date | null
  /** Null before the run is sent, when there is no JSON to link to. */
  readonly jsonUrl: string | null
}

const time = (at: number | Date): Markup => html`<time datetime="${new Date(at).toISOString()}">${momentText(at)}</time>`

/** `claude-sonnet-5, claude-haiku-5-5 and 2 more`. */
function modelsText(models: readonly string[]): string {
  const names = models.map((name) => (name === 'Other model' ? 'another model' : name))
  if (names.length > 3) return `${names.slice(0, 2).join(', ')} and ${String(names.length - 2)} more`
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`
}

/** What `+ (1 unpriced)` after a cost means. */
function unpricedText(cost: SharedCost): string {
  if (cost.kind !== 'partial') return ''
  return ` The plus sign means the real figure is higher: ${countOf(cost.unpriced, 'agent')} used a model with no known price.`
}

const failedMark = (step: SharedStep): Markup | null => (step.failed ? html` <span class="failed">failed</span>` : null)

function factsOf(summary: ShareSummary): Markup {
  const { steps, waits, lanes } = summary
  const failed = steps.filter((step) => step.failed).length
  const waited = waits.reduce((sum, wait) => sum + wait.ms, 0)
  const facts: readonly (readonly [Markup | string, string, string])[] = [
    ['Cost', costText(summary.cost), totalText(summary.tokens)],
    ['Active', durationText(summary.activeMs), `of ${durationText(summary.wallMs)}`],
    ['Waiting for a person', durationText(waited), countOf(waits.length, 'wait')],
    [failed === 0 ? 'Failed steps' : html`<a href="#failed">Failed steps</a>`, countText(failed), `of ${countText(steps.length)}`],
    ['Sub-agents', countText(lanes.length), lanes.length === 0 ? 'one agent did it all' : 'beside the main agent'],
  ]
  return html`<dl class="facts">${facts.map(
    ([name, value, note]) => html`<div><dt>${name}</dt><dd><strong>${value}</strong> <span>${note}</span></dd></div>`,
  )}</dl>`
}

function toolsOf(steps: readonly SharedStep[]): Markup {
  const tools = new Map<string, { count: number; failed: number; ms: number; category: string }>()
  for (const step of steps) {
    const tool = tools.get(step.tool) ?? { count: 0, failed: 0, ms: 0, category: step.category }
    tool.count += 1
    tool.failed += step.failed ? 1 : 0
    tool.ms += step.ms ?? 0
    tools.set(step.tool, tool)
  }
  const rows = [...tools].sort(([a, x], [b, y]) => y.count - x.count || (a < b ? -1 : 1))
  const most = rows[0]?.[1].count ?? 1
  return html`<table>
<caption>Steps by tool</caption>
<thead><tr><th scope="col">Tool</th><th scope="col" class="n">Steps</th><td class="bar"></td><th scope="col" class="n">Failed</th><th scope="col" class="n">Time</th></tr></thead>
<tbody>${rows.map(
    ([name, tool]) => html`<tr><th scope="row">${name}</th><td class="n">${countText(tool.count)}</td><td class="bar"><svg aria-hidden="true" width="100%" height="10"><rect class="t-${tool.category.toLowerCase()}" width="${Math.round((tool.count / most) * 1000) / 10}%" height="10" rx="2"/></svg></td><td class="n">${tool.failed === 0 ? '0' : html`<span class="failed">${countText(tool.failed)}</span>`}</td><td class="n">${durationText(tool.ms)}</td></tr>`,
  )}</tbody>
</table>`
}

const stepRow = (step: SharedStep): Markup =>
  html`<tr><th scope="row">${step.tool}${failedMark(step)}</th><td class="n">${stepText(step.ms)}</td><td class="n">${durationText(step.at)}</td><td>${laneName(step.lane)}</td></tr>`

const stepTable = (caption: Markup | null, steps: readonly SharedStep[]): Markup => html`<table>
${caption}
<thead><tr><th scope="col">Tool</th><th scope="col" class="n">Took</th><th scope="col" class="n">Started at</th><th scope="col">By</th></tr></thead>
<tbody>${steps.map(stepRow)}</tbody>
</table>`

function tokensOf({ tokens }: ShareSummary): Markup {
  if (tokens.kind === 'unmeasured') return html`<h2>Tokens</h2><p>The log of this run holds no token counts.</p>`
  const kinds = [
    ['Input', tokens.input],
    ['Output', tokens.output],
    ['Cache read', tokens.cacheRead],
    ['Cache write', tokens.cacheWrite],
  ] as const
  return html`<table>
<caption>Tokens by kind</caption>
<thead><tr><th scope="col">Kind</th><th scope="col" class="n">Tokens</th></tr></thead>
<tbody>${kinds.map(([name, count]) => html`<tr><th scope="row">${name}</th><td class="n">${countText(count)}</td></tr>`)}</tbody>
</table>`
}

function pausesOf({ waits, idleGaps }: ShareSummary): Markup | null {
  const pauses = [
    ...waits.map((span) => ({ ...span, what: 'Waited for a person' })),
    ...idleGaps.map((span) => ({ ...span, what: 'Idle' })),
  ].sort((a, b) => a.at - b.at)
  if (pauses.length === 0) return null
  return html`<table>
<caption>Waits and idle time</caption>
<thead><tr><th scope="col">Pause</th><th scope="col" class="n">Lasted</th><th scope="col" class="n">Started at</th></tr></thead>
<tbody>${pauses.map((pause) => html`<tr><th scope="row">${pause.what}</th><td class="n">${durationText(pause.ms)}</td><td class="n">${durationText(pause.at)}</td></tr>`)}</tbody>
</table>`
}

function agentsOf({ lanes, steps }: ShareSummary): Markup | null {
  if (lanes.length === 0) return null
  const counts = new Map<number, number>()
  for (const step of steps) counts.set(step.lane, (counts.get(step.lane) ?? 0) + 1)
  return html`<table>
<caption>Sub-agents</caption>
<thead><tr><th scope="col">Agent</th><th scope="col" class="n">Ran for</th><th scope="col" class="n">Steps</th><th scope="col" class="n">Cost and tokens</th></tr></thead>
<tbody>${lanes.map(
    (lane, i) => html`<tr><th scope="row">${laneName(i + 1)}</th><td class="n">${durationText(lane.ms)}</td><td class="n">${countText(counts.get(i + 1) ?? 0)}</td><td class="n"><span class="keep">${costText(lane.cost)}</span> <span class="keep dim">${totalText(lane.tokens)}</span></td></tr>`,
  )}</tbody>
</table>`
}

/** `This link ends <date>`, or who sets the date while there is none. */
const endOf = (expiresAt: Date | null): Markup => (expiresAt === null ? html`on a date the server sets` : time(expiresAt))

export function runPage({ summary, expiresAt, jsonUrl }: RunPage): string {
  const { steps, cost, models } = summary
  const runner = RUNNERS[summary.runner]
  const failed = steps.filter((step) => step.failed)
  const longest = steps
    .filter((step) => step.ms !== null)
    .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0) || a.at - b.at)
    .slice(0, LONGEST)
  const pricesAsOf = 'pricesAsOf' in cost ? cost.pricesAsOf : null
  const pauses = pausesOf(summary)
  const agents = agentsOf(summary)

  return documentOf(
    `${runner} run, ${durationText(summary.wallMs)}`,
    html`<header>
<p>One run of a coding agent, shared from Telltale</p>
<p>This link ends ${endOf(expiresAt)}</p>
</header>
<main>
<h1>${runner} ran for <span class="keep">${durationText(summary.wallMs)}</span> and took <span class="keep">${countOf(steps.length, 'step')}</span></h1>
<p class="lead">Started ${time(summary.startedAt)}${models.length === 0 ? null : ` with ${modelsText(models)}`}. The text of the run is not here: <a href="#left-out">see what was left out</a>.</p>
${factsOf(summary)}
<section aria-labelledby="timeline">
<h2 id="timeline">Timeline</h2>
${steps.length === 0 ? html`<p>This run took no steps.</p>` : timelineOf(summary)}
</section>
<div class="pair">
${steps.length === 0 ? null : html`<section>${toolsOf(steps)}</section>`}
${failed.length === 0 ? null : html`<section id="failed">${stepTable(html`<caption>Failed steps</caption>`, failed.slice(0, FAILURES))}${
    failed.length > FAILURES ? html`<p class="note">${countOf(failed.length - FAILURES, 'more failed step')} not shown here.</p>` : null
  }</section>`}
${longest.length === 0 ? null : html`<section>${stepTable(html`<caption>Longest steps</caption>`, longest)}</section>`}
${pauses === null ? null : html`<section>${pauses}</section>`}
<section>${tokensOf(summary)}</section>
${agents === null ? null : html`<section>${agents}</section>`}
</div>
${steps.length === 0 ? null : html`<details>
<summary>${steps.length > LISTED ? `The first ${countText(LISTED)} of ${countText(steps.length)} steps, in order` : `All ${countOf(steps.length, 'step')}, in order`}</summary>
${stepTable(null, steps.slice(0, LISTED))}
</details>`}
<section id="left-out" class="left-out" aria-labelledby="left-out-title">
<h2 id="left-out-title">What was left out</h2>
<p>These never left the sender’s machine: the title, prompts and replies, commands and their output, code, file paths, the names of the project, folder and branch, session ids and links. An MCP tool shows as “MCP tool”, and any other tool or model that is not a public name shows as “Other”.</p>
<p>The cost is an estimate from list prices${pricesAsOf === null ? null : ` read on ${dayText(pricesAsOf)}`}, not a bill.${unpricedText(cost)} Times under “Started at” count from the start of the run.</p>
<p>This link ends ${endOf(expiresAt)}, or sooner if its sender deletes it. Until then the same facts are here ${jsonUrl === null ? 'as JSON' : html`<a href="${jsonUrl}">as JSON</a>`}.</p>
</section>
</main>`,
  )
}
