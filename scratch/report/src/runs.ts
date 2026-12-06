/**
 * `--runs` and `--run <RunId>`: assemble the runs of all three runners

 *
 * Prints counts, timings and token figures only. No title, prompt, path,
 * command or project name from a log reaches the output.
 */

import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  absPath,
  agyRunOf,
  agySessionFile,
  agySummariesById,
  assembleAgyRun,
  assembleClaudeRun,
  assembleCodexRun,
  claudeLogPathOf,
  claudeSessionFile,
  codexLogPathOf,
  codexRunOf,
  codexSessionFile,
  EventTally,
  instant,
  projectId,
  projectRootOf,
  sourceId,
  sumCostEstimates,
  TOOL_CATEGORIES,
  type AbsPath,
  type CostEstimate,
  type FileAccess,
  type Instant,
  type Project,
  type RunAssembler,
  type RunAssemblerOptions,
  type RunnerKind,
  type ScanIndexEntry,
  type SessionFile,
  type ToolCategory,
} from 'agent-logs'
import { AGY_SUMMARIES_FILE, readAgySummaries } from 'agent-logs/node'

import { agyTranscripts, readAgyHistory } from './agy-files.ts'
import { walkFiles } from './walk.ts'

const DAY = 86_400_000

export interface RunRoots {
  readonly claude: string
  readonly codex: string
  readonly agy: string
}

/** One run's files, before assembly. */
interface RunPlan {
  readonly id: string
  readonly runner: RunnerKind
  root: SessionFile | null
  readonly subs: SessionFile[]
  bytes: number
  newest: number
}

/** Every run of one runner, and what could not join one. */
interface Plans {
  readonly runs: readonly RunPlan[]
  /** Sub-agent files whose run is unknown or has no root file. */
  readonly orphanSubs: number
  readonly orphanWhy: ReadonlyMap<string, number>
}

const bump = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1)
}

/* ------------------------------------------------------------ Claude Code -- */

async function claudePlans(files: FileAccess, rootDir: string, cutoff: number | null, now: Instant): Promise<Plans> {
  const root = absPath(rootDir)
  const source = sourceId('claude-local')
  const byRun = new Map<string, { root: string | null; subs: string[]; bytes: number; newest: number }>()
  for (const entry of await walkFiles(files, root)) {
    const at = claudeLogPathOf(entry.relative)
    if (at === null) continue
    const info = await files.stat(entry.path)
    if (info === null || info.isDirectory) continue
    let run = byRun.get(at.session)
    if (run === undefined) {
      run = { root: null, subs: [], bytes: 0, newest: 0 }
      byRun.set(at.session, run)
    }
    if (at.kind === 'session') run.root = entry.relative
    else run.subs.push(entry.relative)
    run.bytes += info.sizeBytes
    run.newest = Math.max(run.newest, info.mtimeMs)
  }
  const runs: RunPlan[] = []
  let orphanSubs = 0
  const orphanWhy = new Map<string, number>()
  for (const [id, run] of byRun) {
    if (cutoff !== null && run.newest < cutoff) continue
    if (run.root === null) {
      orphanSubs += run.subs.length
      bump(orphanWhy, 'no root file')
      continue
    }
    const rootFile = await claudeSessionFile(files, root, run.root, source, now)
    const subs: SessionFile[] = []
    for (const rel of run.subs) {
      const sub = await claudeSessionFile(files, root, rel, source, now)
      if (sub !== null) subs.push(sub)
    }
    runs.push({ id, runner: 'claude_code', root: rootFile, subs, bytes: run.bytes, newest: run.newest })
  }
  return { runs, orphanSubs, orphanWhy }
}

/* ------------------------------------------------------------------ Codex -- */

async function codexPlans(files: FileAccess, rootDir: string, cutoff: number | null, now: Instant): Promise<Plans> {
  const source = sourceId('codex-local')
  /* every rollout by the id its name carries; heads are read only for recent ones */
  const pathOf = new Map<string, AbsPath>()
  const recent: { readonly path: AbsPath; readonly mtimeMs: number }[] = []
  for (const entry of await walkFiles(files, absPath(rootDir))) {
    const at = codexLogPathOf(entry.path)
    if (at === null) continue
    pathOf.set(at.session, entry.path)
    const info = await files.stat(entry.path)
    if (info === null || info.isDirectory) continue
    if (cutoff === null || info.mtimeMs >= cutoff) recent.push({ path: entry.path, mtimeMs: info.mtimeMs })
  }

  const byRun = new Map<string, RunPlan>()
  const planOf = (id: string): RunPlan => {
    let plan = byRun.get(id)
    if (plan === undefined) {
      plan = { id, runner: 'codex', root: null, subs: [], bytes: 0, newest: 0 }
      byRun.set(id, plan)
    }
    return plan
  }
  let orphanSubs = 0
  const orphanWhy = new Map<string, number>()
  const rootsSeen = new Set<string>()
  for (const { path } of recent) {
    const file = await codexSessionFile(files, path, source, now)
    if (file === null) continue
    const run = codexRunOf(file)
    if (run === null) {
      orphanSubs += 1
      bump(orphanWhy, 'no payload.session_id')
      continue
    }
    const plan = planOf(run)
    if (file.head.lineage.kind === 'sub-agent') plan.subs.push(file)
    else {
      plan.root = file
      rootsSeen.add(run)
    }
    plan.bytes += file.file.sizeBytes
    plan.newest = Math.max(plan.newest, file.file.mtimeMs)
  }
  /* a recent sub-agent of an older run: fetch that run's root by its id */
  for (const plan of byRun.values()) {
    if (rootsSeen.has(plan.id)) continue
    const path = pathOf.get(plan.id)
    const file = path === undefined ? null : await codexSessionFile(files, path, source, now)
    if (file !== null && file.head.lineage.kind !== 'sub-agent') {
      plan.root = file
      plan.bytes += file.file.sizeBytes
    }
  }
  const runs: RunPlan[] = []
  for (const plan of byRun.values()) {
    if (plan.root === null) {
      orphanSubs += plan.subs.length
      bump(orphanWhy, 'session_id names no rollout on disk')
      continue
    }
    runs.push(plan)
  }
  return { runs, orphanSubs, orphanWhy }
}

/* ------------------------------------------------------------ Antigravity -- */

async function agyPlans(files: FileAccess, rootDir: string, cutoff: number | null, now: Instant): Promise<Plans> {
  const source = sourceId('agy-local')
  const root = absPath(rootDir)
  const summaries = readAgySummaries(join(rootDir, AGY_SUMMARIES_FILE))
  const rows = agySummariesById(summaries.kind === 'read' ? summaries.rows : [])
  const history = await readAgyHistory(files, root)
  const all: SessionFile[] = []
  for (const path of await agyTranscripts(files, root)) {
    const file = await agySessionFile(files, path, rows, history, source, now)
    if (file !== null) all.push(file)
  }
  const byRun = new Map<string, RunPlan>()
  let orphanSubs = 0
  const orphanWhy = new Map<string, number>()
  for (const file of all) {
    const run = agyRunOf(file)
    if (run === null) {
      orphanSubs += 1
      bump(orphanWhy, 'no root in conversation_summaries.db')
      continue
    }
    let plan = byRun.get(run)
    if (plan === undefined) {
      plan = { id: run, runner: 'agy', root: null, subs: [], bytes: 0, newest: 0 }
      byRun.set(run, plan)
    }
    if (file.head.lineage.kind === 'sub-agent') plan.subs.push(file)
    else plan.root = file
    plan.bytes += file.file.sizeBytes
    plan.newest = Math.max(plan.newest, file.file.mtimeMs)
  }
  const runs: RunPlan[] = []
  for (const plan of byRun.values()) {
    if (cutoff !== null && plan.newest < cutoff) continue
    if (plan.root === null) {
      orphanSubs += plan.subs.length
      bump(orphanWhy, 'parent transcript missing')
      continue
    }
    runs.push(plan)
  }
  return { runs, orphanSubs, orphanWhy }
}

/* --------------------------------------------------------------- assemble -- */

function projectOf(root: SessionFile): Project {
  const cwd = root.head.cwd.kind === 'read' ? root.head.cwd.value : null
  const repo = cwd === null ? null : projectRootOf(cwd, null)
  return {
    id: projectId(repo ?? 'unassigned'),
    name: repo === null ? 'unassigned' : (repo.split(/[\\/]/).filter((p) => p.length > 0).at(-1) ?? repo),
    repoRoot: repo,
    worktreePaths: [],
    galaxyCenter: { x: 0, y: 0 },
    galaxyRadius: 1,
  }
}

const SOURCES: Readonly<Record<RunnerKind, string>> = {
  claude_code: 'claude-local',
  codex: 'codex-local',
  agy: 'agy-local',
}

async function assemble(
  files: FileAccess,
  plan: RunPlan,
  keep: 'summary' | 'full',
  tally: EventTally,
): Promise<RunAssembler | null> {
  const root = plan.root
  if (root === null) return null
  const options: RunAssemblerOptions = {
    sourceId: sourceId(SOURCES[plan.runner]),
    sourceLabel: 'This PC',
    project: projectOf(root),
    keep,
  }
  switch (plan.runner) {
    case 'claude_code':
      return assembleClaudeRun(files, root, plan.subs, options, tally)
    case 'codex':
      return assembleCodexRun(files, root, plan.subs, options, tally)
    case 'agy':
      return assembleAgyRun(files, root, plan.subs, options, tally)
  }
}

/* ---------------------------------------------------------------- output -- */

const hm = (ms: number): string => {
  const s = Math.round(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${String(h)}h${String(m).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`
}

const dollarsOf = (cost: CostEstimate): string => {
  switch (cost.kind) {
    case 'priced':
      return `$${cost.dollars.toFixed(2)}`
    case 'unpriced':
      return `$${(cost.partialDollars ?? 0).toFixed(2)}+ (unpriced: ${cost.unpricedModels.join(', ')})`
    case 'unmeasured':
      return `unmeasured (${cost.why})`
  }
}

const rssMb = (): string => (process.resourceUsage().maxRSS / 1024).toFixed(1)

const LABEL: Readonly<Record<RunnerKind, string>> = { claude_code: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }

async function reportRunner(
  files: FileAccess,
  runner: RunnerKind,
  plans: Plans,
): Promise<{ readonly runs: number; readonly broken: number }> {
  const start = performance.now()
  const tally = new EventTally()
  const entries: ScanIndexEntry[] = []
  const steps: Record<ToolCategory, number> = { Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 }
  const d = {
    broken: 0,
    failed: 0,
    duplicateToolCalls: 0,
    orphanResults: 0,
    repeatedResults: 0,
    unanswered: 0,
    unjoined: 0,
    limitHits: 0,
    copied: 0,
    subAgentFiles: 0,
    subAgentsJoined: 0,
  }
  let largest: { readonly bytes: number; readonly files: number; readonly steps: number; readonly id: string } | null = null

  for (const plan of plans.runs) {
    let assembler: RunAssembler | null
    try {
      assembler = await assemble(files, plan, 'summary', tally)
    } catch (thrown) {
      d.failed += 1
      console.error(`assembly failed: ${thrown instanceof Error ? thrown.name : 'error'}`)
      continue
    }
    if (assembler === null) continue
    const entry = assembler.summarize(assembler.fingerprints())
    entries.push(entry)
    if (!assembler.tokenCheck().holds) d.broken += 1
    const g = assembler.diagnostics
    d.duplicateToolCalls += g.duplicateToolCalls
    d.orphanResults += g.orphanResults
    d.repeatedResults += g.repeatedResults
    d.unanswered += g.unansweredCalls
    d.unjoined += g.unjoinedCalls
    d.limitHits += g.limitHits
    d.copied += g.copiedHistoryLines
    d.subAgentFiles += plan.subs.length
    d.subAgentsJoined += assembler.fingerprints().length - 1
    for (const c of TOOL_CATEGORIES) steps[c] += entry.toolCounts[c]
    if (largest === null || plan.bytes > largest.bytes) {
      largest = { bytes: plan.bytes, files: 1 + plan.subs.length, steps: entry.stepCount, id: entry.runId }
    }
  }

  let subAgents = 0
  let turns = 0
  let waits = 0
  let waitMs = 0
  let activeMs = 0
  let tokens = 0
  let stepTotal = 0
  for (const e of entries) {
    subAgents += e.subAgentCount
    turns += e.turnCount
    waits += e.waitCount
    waitMs += e.totalWaitDuration
    activeMs += e.activeDuration
    tokens += e.tokensTotal
    stepTotal += e.stepCount
  }
  const snap = tally.snapshot()
  const secs = ((performance.now() - start) / 1000).toFixed(2)
  const why = [...plans.orphanWhy].map(([k, v]) => `${k}: ${String(v)}`).join(', ')

  console.log(`\n${LABEL[runner]}`)
  console.log(`runs: ${String(entries.length)} (failed: ${String(d.failed)})`)
  console.log(
    `sub-agents: ${String(subAgents)} (files joined to a run: ${String(d.subAgentsJoined)} of ${String(d.subAgentFiles + plans.orphanSubs)}; left without a run: ${String(plans.orphanSubs)}${why.length > 0 ? ` [${why}]` : ''})`,
  )
  console.log(`steps: ${String(stepTotal)} (${TOOL_CATEGORIES.map((c) => `${c}=${String(steps[c])}`).join(', ')})`)
  console.log(`turns: ${String(turns)}`)
  console.log(`waits: ${String(waits)}, total wait: ${hm(waitMs)}`)
  console.log(`active time: ${hm(activeMs)}`)
  console.log(`tokens: ${tokens.toLocaleString('en-US')}`)
  const costed = entries.filter((e) => e.costEstimate.kind !== 'unmeasured')
  console.log(
    `est. ${dollarsOf(sumCostEstimates(costed.map((e) => e.costEstimate)))} over ${String(costed.length)} runs (${String(entries.length - costed.length)} runs made no API call)`,
  )
  console.log(`token conservation broken in: ${String(d.broken)} runs`)
  console.log(
    `lines: ${String(snap.lines)}, malformed: ${String(snap.malformedLines)}, duplicate tool calls: ${String(d.duplicateToolCalls)}, repeated results: ${String(d.repeatedResults)}, results with no call: ${String(d.orphanResults)}, calls with no result: ${String(d.unanswered)}`,
  )
  if (runner === 'codex') {
    console.log(`usage-limit hits: ${String(d.limitHits)}, fork lines passed over as copied history: ${String(d.copied)}`)
  }
  if (runner === 'agy') console.log(`calls left unjoined (interrupted turn or open tail): ${String(d.unjoined)}`)
  if (largest !== null) {
    console.log(
      `largest run: ${(largest.bytes / 1024 / 1024).toFixed(1)} MB in ${String(largest.files)} files, ${String(largest.steps)} steps (pass --run with its id; printed on stderr)`,
    )
    console.error(`largest ${LABEL[runner]} run id: ${largest.id}`)
  }
  console.log(`elapsed: ${secs}s`)
  return { runs: entries.length, broken: d.broken }
}

export async function runRunsReport(files: FileAccess, roots: RunRoots, days: number): Promise<void> {
  const start = performance.now()
  const cutoff = Date.now() - days * DAY
  const now = instant(Date.now())
  console.log(`scratch report --runs (all runners, last ${String(days)} days, summary mode)`)
  let runs = 0
  let broken = 0
  const sections: readonly [RunnerKind, () => Promise<Plans>][] = [
    ['claude_code', () => claudePlans(files, roots.claude, cutoff, now)],
    ['codex', () => codexPlans(files, roots.codex, cutoff, now)],
    ['agy', () => agyPlans(files, roots.agy, cutoff, now)],
  ]
  for (const [runner, plans] of sections) {
    const r = await reportRunner(files, runner, await plans())
    runs += r.runs
    broken += r.broken
  }
  const secs = ((performance.now() - start) / 1000).toFixed(2)
  console.log(`\nall runners: ${String(runs)} runs, token conservation broken in ${String(broken)}`)
  console.log(`peak RSS: ${rssMb()} MB, elapsed: ${secs}s`)
}

const clock = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')

export async function runOneRunReport(files: FileAccess, roots: RunRoots, id: string): Promise<void> {
  const start = performance.now()
  const colon = id.indexOf(':')
  const runner = id.slice(0, colon)
  const session = id.slice(colon + 1)
  const now = instant(Date.now())
  let plans: Plans
  if (runner === 'claude_code') plans = await claudePlans(files, roots.claude, null, now)
  else if (runner === 'codex') plans = await codexPlans(files, roots.codex, null, now)
  else if (runner === 'agy') plans = await agyPlans(files, roots.agy, null, now)
  else {
    console.error('--run takes a run id, <claude_code|codex|agy>:<session id>')
    process.exitCode = 2
    return
  }
  const plan = plans.runs.find((p) => p.id === session)
  const assembler = plan === undefined ? null : await assemble(files, plan, 'full', new EventTally())
  if (plan === undefined || assembler === null) {
    console.error(`no run ${id} under its runner's root`)
    process.exitCode = 1
    return
  }
  const record = assembler.finish()
  const check = assembler.tokenCheck()
  const g = assembler.diagnostics
  const r = record.run

  console.log(`scratch report --run (${LABEL[plan.runner]}, full mode)`)
  console.log(
    `files: ${String(1 + plan.subs.length)}, size: ${(plan.bytes / 1024 / 1024).toFixed(1)} MB, started ${clock(r.startedAt)}, wall ${hm(r.wallDuration)}, active ${hm(r.activeDuration)}`,
  )
  console.log(
    `steps: ${String(r.stepCount)}, turns: ${String(r.turnCount)}, waits: ${String(r.waitCount)} (${hm(r.totalWaitDuration)}), sub-agents: ${String(r.subAgentCount)}, tokens: ${r.tokensTotal.toLocaleString('en-US')}, est. ${dollarsOf(r.costEstimate)}`,
  )
  console.log(`models: ${r.models.map((m) => `${m.model}×${String(m.calls)}`).join(', ')}`)
  console.log(
    `token conservation: ${check.holds ? 'holds' : 'BROKEN'}; calls with no result: ${String(g.unansweredCalls)}, results with no call: ${String(g.orphanResults)}, usage-limit hits: ${String(g.limitHits)}`,
  )

  console.log('\nturns (index, start, end, prompt length)')
  for (const t of record.turns) {
    console.log(`  ${String(t.index)}\t${clock(t.startedAt)}\t${clock(t.endedAt)}\t${String(t.previewText.length)} chars`)
  }
  console.log('\nsteps (seq, start, category, session, duration, tokens)')
  for (const s of record.steps) {
    const lane = s.sessionId === r.rootSession.id ? 'main' : 'sub'
    const took = s.duration === null ? '-' : `${(s.duration / 1000).toFixed(1)}s`
    console.log(
      `  ${String(s.sequenceIndex)}\t${clock(s.startedAt)}\t${s.category}\t${lane}\t${took}\t${String(s.tokenShareTotal)}${s.isError ? '\terror' : ''}`,
    )
  }
  console.log('\nwaits (turn, start, end, duration)')
  for (const w of record.waits) {
    console.log(`  ${w.id.split(':').at(-1) ?? ''}\t${clock(w.startedAt)}\t${clock(w.endedAt)}\t${hm(w.duration)}`)
  }
  console.log('\nidle gaps (start, end, duration, includes a wait)')
  for (const gap of record.idleGaps) {
    console.log(`  ${clock(gap.startedAt)}\t${clock(gap.endedAt)}\t${hm(gap.duration)}\t${gap.includesWait ? 'yes' : 'no'}`)
  }
  console.log('\nsub-agents (start, end, depth, lane, steps, blocking, joined to spawn)')
  for (const s of record.subAgents) {
    console.log(
      `  ${clock(s.startedAt)}\t${clock(s.endedAt)}\t${String(s.depth)}\t${String(s.lane)}\t${String(s.stepCount)}\t${s.blocking ? 'blocking' : '-'}\t${s.spawnStepId === null ? 'no' : 'yes'}`,
    )
  }
  console.log('\nhour groups (bucket, sub-agents, steps)')
  for (const grp of record.subAgentGroups) {
    console.log(`  ${clock(grp.bucketStart)}\t${String(grp.subAgentCount)}\t${String(grp.stepCount)}`)
  }
  const secs = ((performance.now() - start) / 1000).toFixed(2)
  console.log(`\npeak RSS: ${rssMb()} MB, heap used now: ${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)} MB, elapsed: ${secs}s`)
}
