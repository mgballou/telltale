/**
 * `--html`: the HTML report.
 *
 * Brings the scan index up to date through `ScanIndex` (the same pass as
 * `--index`), then prints per runner and period the runs, sub-agents, tokens
 * and est. dollars, and per runner the files, malformed lines and unknown
 * event types.
 *
 * Stdout carries counts and timings only, safe to paste. Project names appear
 * only in the HTML page, which goes to `~/.cache/runs-scratch/report.html`
 * (`--html-file` to move it), outside the repo.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  sumCostEstimates,
  type CostEstimate,
  type FileAccess,
  type LogFile,
  type RunnerKind,
  type ScanIndexEntry,
} from 'agent-logs'

import { saveSnapshot, updateIndex, type IndexArgs } from './scan.ts'

export interface DemoArgs extends IndexArgs {
  readonly htmlFile: string
}

const DAY = 86_400_000
const RUNNERS: readonly RunnerKind[] = ['claude_code', 'codex', 'agy']
const LABEL: Readonly<Record<RunnerKind, string>> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
}

/** The periods every per-runner figure is cut by; a run belongs to the period its start falls in. */
const PERIODS: readonly { readonly label: string; readonly days: number | null }[] = [
  { label: 'last 7 days', days: 7 },
  { label: 'last 30 days', days: 30 },
  { label: 'all time', days: null },
]

/* ------------------------------------------------------------- figures -- */

/** Runs, sub-agents, steps, tokens and cost for a set of index entries. */
export interface Totals {
  readonly runs: number
  readonly subAgents: number
  readonly steps: number
  readonly tokens: number
  readonly cost: CostEstimate
}

export function totalsOf(entries: readonly ScanIndexEntry[]): Totals {
  let subAgents = 0
  let steps = 0
  let tokens = 0
  for (const e of entries) {
    subAgents += e.subAgentCount
    steps += e.stepCount
    tokens += e.tokensTotal
  }
  const costed = entries.filter((e) => e.costEstimate.kind !== 'unmeasured')
  return { runs: entries.length, subAgents, steps, tokens, cost: sumCostEstimates(costed.map((e) => e.costEstimate)) }
}

/** `est. $X`, or `est. $X+ (N unpriced)` when some runs used a model with no price. */
export function estDollars(cost: CostEstimate): string {
  switch (cost.kind) {
    case 'priced':
      return `est. $${cost.dollars.toFixed(2)}`
    case 'unpriced': {
      const unpriced = (cost.totalRunCount ?? 0) - (cost.pricedRunCount ?? 0)
      return `est. $${(cost.partialDollars ?? 0).toFixed(2)}+ (${String(unpriced)} unpriced)`
    }
    case 'unmeasured':
      return 'est. —'
  }
}

/** What the index read from one runner's files. */
export interface FileFigures {
  readonly files: number
  readonly rootFiles: number
  readonly subAgentFiles: number
  readonly bytes: number
  readonly malformedLines: number
  readonly unknownEvents: number
}

export function fileFiguresOf(files: readonly LogFile[]): FileFigures {
  let subAgentFiles = 0
  let bytes = 0
  let malformedLines = 0
  let unknownEvents = 0
  for (const f of files) {
    if (f.isSubAgentFile) subAgentFiles += 1
    bytes += f.sizeBytes
    malformedLines += f.malformedLineCount
    unknownEvents += f.unknownEventCount
  }
  return { files: files.length, rootFiles: files.length - subAgentFiles, subAgentFiles, bytes, malformedLines, unknownEvents }
}

/** One project's last-30-day totals. The name is real and goes only to the HTML page. */
interface ProjectRow {
  readonly name: string
  readonly runners: readonly RunnerKind[]
  readonly totals: Totals
}

function projectRows(entries: readonly ScanIndexEntry[]): readonly ProjectRow[] {
  const byProject = new Map<string, ScanIndexEntry[]>()
  for (const e of entries) {
    const list = byProject.get(e.projectId)
    if (list === undefined) byProject.set(e.projectId, [e])
    else list.push(e)
  }
  const rows: ProjectRow[] = []
  for (const list of byProject.values()) {
    const first = list[0]
    if (first === undefined) continue
    rows.push({
      name: first.projectName,
      runners: RUNNERS.filter((r) => list.some((e) => e.runner === r)),
      totals: totalsOf(list),
    })
  }
  return rows.sort((a, b) => b.totals.tokens - a.totals.tokens || a.name.localeCompare(b.name))
}

/* --------------------------------------------------------------- output -- */

const n = (v: number): string => v.toLocaleString('en-US')
const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const secs = (ms: number): string => `${(ms / 1000).toFixed(2)}s`

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)

function table(head: readonly string[], rows: readonly (readonly string[])[], numericFrom = 1): string {
  const th = head.map((h, i) => `<th${i >= numericFrom ? ' class="num"' : ''}>${escapeHtml(h)}</th>`).join('')
  const body = rows
    .map((r) => `<tr>${r.map((c, i) => `<td${i >= numericFrom ? ' class="num"' : ''}>${escapeHtml(c)}</td>`).join('')}</tr>`)
    .join('\n')
  return `<table><thead><tr>${th}</tr></thead><tbody>\n${body}\n</tbody></table>`
}

interface Page {
  readonly generatedAt: string
  readonly periodRows: readonly (readonly string[])[]
  readonly fileRows: readonly (readonly string[])[]
  readonly projects: readonly ProjectRow[]
  readonly timing: string
}

function pageHtml(page: Page): string {
  const projectTable = table(
    ['Project', 'Runners', 'Runs', 'Sub-agents', 'Tokens', 'Est. $'],
    page.projects.map((p) => [
      p.name,
      p.runners.map((r) => LABEL[r]).join(', '),
      n(p.totals.runs),
      n(p.totals.subAgents),
      n(p.totals.tokens),
      estDollars(p.totals.cost),
    ]),
    2,
  )
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Runs scratch report</title>
<style>
:root { --bg: #fbfaf7; --fg: #1d1c1a; --muted: #6b675f; --rule: #e2ded5; --head: #f1eee7; }
@media (prefers-color-scheme: dark) { :root { --bg: #161513; --fg: #ebe8e1; --muted: #9a958b; --rule: #34312c; --head: #211f1c; } }
body { margin: 0; padding: 24px 16px 48px; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, sans-serif; }
main { max-width: 960px; margin: 0 auto; }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 28px 0 8px; }
p.muted, .muted { color: var(--muted); }
.wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { padding: 6px 10px; border-bottom: 1px solid var(--rule); text-align: left; white-space: nowrap; }
th { background: var(--head); font-weight: 600; }
.num { text-align: right; }
</style>
</head>
<body>
<main>
<h1>Runs scratch report</h1>
<p class="muted">Generated ${escapeHtml(page.generatedAt)} from this PC's logs. Dollar figures are estimates from the package's price table. ${escapeHtml(page.timing)}</p>
<h2>Per runner and period</h2>
<div class="wrap">${table(['Runner', 'Period', 'Runs', 'Sub-agents', 'Steps', 'Tokens', 'Est. $'], page.periodRows, 2)}</div>
<h2>Per runner: files</h2>
<div class="wrap">${table(['Runner', 'Files', 'Root files', 'Sub-agent files', 'Size', 'Malformed lines', 'Unknown events'], page.fileRows)}</div>
<h2>Per project, last 30 days (worktrees folded)</h2>
<div class="wrap">${projectTable}</div>
</main>
</body>
</html>
`
}

/* ----------------------------------------------------------------- main -- */

export async function runDemoReport(inner: FileAccess, args: DemoArgs): Promise<void> {
  const total = performance.now()
  console.log(`scratch report --html (${args.full ? 'full' : 'incremental'} scan)`)
  const pass = await updateIndex(inner, args)
  const { index, update, loaded } = pass
  const saved = await saveSnapshot(index, args.indexFile)

  const now = Date.now()
  const entries = index.entries()
  const logFiles = index.snapshot().files

  console.log(
    `scan: ${secs(pass.scanMs)}; snapshot ${loaded.why} (${mb(loaded.bytes)}, parse ${secs(loaded.parseMs)}); files read ${n(pass.filesRead)} (${mb(pass.bytesRead)}); runs changed ${n(update.changedRunIds.length)}; saved ${mb(saved.bytes)} in ${secs(saved.ms)}`,
  )

  const periodRows: string[][] = []
  console.log('\nper runner and period (runs, sub-agents, steps, tokens, est. $)')
  for (const runner of RUNNERS) {
    const mine = entries.filter((e) => e.runner === runner)
    for (const period of PERIODS) {
      const cutoff = period.days === null ? null : now - period.days * DAY
      const t = totalsOf(cutoff === null ? mine : mine.filter((e) => e.startedAt >= cutoff))
      const row = [LABEL[runner], period.label, n(t.runs), n(t.subAgents), n(t.steps), n(t.tokens), estDollars(t.cost)]
      periodRows.push(row)
      console.log(`  ${row.join('\t')}`)
    }
  }
  const all = totalsOf(entries)
  console.log(`  all runners\tall time\t${n(all.runs)}\t${n(all.subAgents)}\t${n(all.steps)}\t${n(all.tokens)}\t${estDollars(all.cost)}`)

  const fileRows: string[][] = []
  console.log('\nper runner files (files, root files, sub-agent files, size, malformed lines, unknown events)')
  for (const runner of RUNNERS) {
    const f = fileFiguresOf(logFiles.filter((l) => l.runner === runner))
    const row = [LABEL[runner], n(f.files), n(f.rootFiles), n(f.subAgentFiles), mb(f.bytes), n(f.malformedLines), n(f.unknownEvents)]
    fileRows.push(row)
    console.log(`  ${row.join('\t')}`)
  }
  const problems = new Map<string, number>()
  for (const p of update.problems) problems.set(p.problem.kind, (problems.get(p.problem.kind) ?? 0) + 1)
  console.log(
    `  problems this pass: ${problems.size === 0 ? 'none' : [...problems].map(([k, v]) => `${k} ${n(v)}`).join(', ')}`,
  )

  const recent = entries.filter((e) => e.startedAt >= now - 30 * DAY)
  const projects = projectRows(recent)
  console.log(`\nprojects with a run in the last 30 days: ${n(projects.length)} (names in the HTML page only)`)

  const timing = `Scan took ${secs(pass.scanMs)}; ${n(pass.filesRead)} files read.`
  const html = pageHtml({
    generatedAt: new Date(now).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    periodRows,
    fileRows,
    projects,
    timing,
  })
  await mkdir(dirname(args.htmlFile), { recursive: true })
  await writeFile(args.htmlFile, html)
  console.log(`\nwrote the HTML page (${n(Buffer.byteLength(html))} bytes); its path is on stderr`)
  console.error(`html page: ${args.htmlFile}`)
  console.log(`elapsed: ${secs(performance.now() - total)}`)
}
