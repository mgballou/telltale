// A fictional corpus of runs in the real log formats, for measuring and recording.
//
//   node scripts/app-check-m2/corpus.ts --out <folder> [--runs 10000]   the team-scale corpus
//   node scripts/app-check-m2/corpus.ts --out <folder> --spec-dataset   the 1,070-run spec dataset
//
// Every run is one of the package's fictional fixture runs (`packages/agent-logs/fixtures/runs`)
// written again with its own ids, project folder, start time, model and token counts. Nothing
// comes from a real log. The same options give the same bytes: the plan is drawn from a seeded
// generator. Write it outside the repo; it is never committed.
//
// `scripts/app-check-m1/corpus.ts` stays as it is: it writes made-up Claude Code and Codex
// text sized by bytes, with malformed lines, for the `record` check. This one copies the fixture
// runs, so Antigravity runs and sub-agents are in it and the counts come out exact.
//
// The spec dataset is small and fixed: 6 projects, 4 sources, 5 models, 30 days from 23 Oct
// 2026. Two of its Claude Code runs are written by `river-runs.ts` instead, shaped for the record
// screen; the CLI prints what each holds.

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { RiverShape, RiverStats } from './river-runs.ts'
import { RIVER_START, riverRun } from './river-runs.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
export const FIXTURES = join(HERE, '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs')

export type Runner = 'claude_code' | 'codex' | 'agy'

export interface RunPlan {
  readonly runner: Runner
  readonly source: string
  readonly project: string
  readonly model: string
  /** Epoch ms. */
  readonly startedAt: number
  /** Times the template's token counts: the run's target total over `TEMPLATE_TOKENS`. */
  readonly tokenScale: number
  readonly subAgents: boolean
  /** A run written by `river-runs.ts` in place of a fixture copy. */
  readonly shape?: RiverShape
}

/** The spec dataset: counts per project, model and source. */
export const SPEC_DATASET = {
  runs: 1070,
  from: Date.UTC(2026, 9, 23),
  days: 30,
  projects: { 'web-app': 412, 'billing-api': 286, infra: 171, 'data-pipeline': 98, mobile: 62, 'docs-site': 41 },
  models: { 'claude-opus-5': 386, 'gpt-6-luna': 301, 'claude-sonnet-5': 228, 'gpt-6.1-sol': 99, 'claude-haiku-4-5': 56 },
  sources: { 'dana-mbp': 402, 'ci-vm-02': 318, 'team-export': 261, 'raj-desktop': 89 },
} as const

/** Mulberry32: small, seeded, the same on every machine. */
export function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffled<T>(xs: readonly T[], next: () => number): T[] {
  const out = [...xs]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    const a = out[i]
    const b = out[j]
    if (a === undefined || b === undefined) continue
    out[i] = b
    out[j] = a
  }
  return out
}

const repeated = (counts: Readonly<Record<string, number>>): string[] =>
  Object.entries(counts).flatMap(([name, n]) => Array.from({ length: n }, () => name))

/** A run's tokens as the reader totals them (input, output, cache read and write) in each
 *  runner's fixture run, main thread only. `corpus.test.ts` checks the corpus lands on target. */
export const TEMPLATE_TOKENS: Readonly<Record<Runner, number>> = { claude_code: 11_887, codex: 68_490, agy: 60_590 }
/** The median run of one real profile, in tokens. */
const MEDIAN_TOKENS = 840_000
/** Log-normal spread: exp(1.2816 × 2.07) ≈ 14.3, so p90 ≈ 12M, as that profile's was. */
const TOKEN_SIGMA = 2.07

/** Log-normal: median 1. */
function logNormal(next: () => number, sigma: number): number {
  const u = Math.max(next(), 1e-12)
  const v = next()
  return Math.exp(sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v))
}

const runnerOfModel = (model: string): Runner => (model.startsWith('claude-') ? 'claude_code' : model.startsWith('gpt-') ? 'codex' : 'agy')

/** A start time in a day of `days` from `from`: weekdays busier, working hours most. */
function startIn(from: number, days: number, next: () => number): number {
  for (;;) {
    const day = Math.floor(next() * days)
    const at = new Date(from + day * 86_400_000)
    const weekend = at.getUTCDay() === 0 || at.getUTCDay() === 6
    if (weekend && next() < 0.6) continue
    const hour = 8 + Math.floor(next() * 11)
    return from + day * 86_400_000 + hour * 3_600_000 + Math.floor(next() * 3_600_000)
  }
}

/** Where the two river-shaped runs go: one project each. */
const RIVER_PROJECTS: Readonly<Record<RiverShape, string>> = { 'river-short': 'billing-api', 'river-long': 'infra' }

/**
 * The spec dataset's 1,070 runs, each count exact. Two of them, a Claude Code run in billing-api and
 * one in infra, are the river-shaped runs of `river-runs.ts`: they keep their project, model
 * and source, so every count still holds.
 */
export function specPlan(seed = 1070): RunPlan[] {
  const plan = plainSpecPlan(seed)
  for (const shape of ['river-short', 'river-long'] as const) {
    const i = plan.findIndex((r) => r.runner === 'claude_code' && r.project === RIVER_PROJECTS[shape] && r.shape === undefined)
    const run = plan[i]
    if (run === undefined) throw new Error(`No Claude Code run in ${RIVER_PROJECTS[shape]}`)
    plan[i] = { ...run, shape, startedAt: RIVER_START[shape], subAgents: true }
  }
  return plan
}

function plainSpecPlan(seed: number): RunPlan[] {
  const next = random(seed)
  const projects = shuffled(repeated(SPEC_DATASET.projects), next)
  const models = shuffled(repeated(SPEC_DATASET.models), next)
  const sources = shuffled(repeated(SPEC_DATASET.sources), next)
  return projects.map((project, i) => {
    const model = models[i] ?? 'claude-opus-5'
    const runner = runnerOfModel(model)
    return {
      runner,
      source: sources[i] ?? 'dana-mbp',
      project,
      model,
      startedAt: startIn(SPEC_DATASET.from, SPEC_DATASET.days, next),
      tokenScale: (MEDIAN_TOKENS * logNormal(next, TOKEN_SIGMA)) / TEMPLATE_TOKENS[runner],
      subAgents: runner === 'claude_code' && next() < 0.2,
    }
  })
}

const TEAM_MODELS: Readonly<Record<Runner, readonly string[]>> = {
  claude_code: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'],
  codex: ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.2-sol'],
  agy: ['gemini-4-argon-high', 'gemini-3.8-flash-high'],
}

/** A team over a year: `runs` runs in 40 projects of falling size, from four machines. */
export function teamPlan(runs: number, seed = 10_000, asOf = Date.now()): RunPlan[] {
  const next = random(seed)
  const projects = Array.from({ length: 40 }, (_, i) => `proj-${String(i + 1).padStart(2, '0')}`)
  const weights = projects.map((_, i) => 1 / (i + 1))
  const total = weights.reduce((a, b) => a + b, 0)
  const pick = (): string => {
    let r = next() * total
    for (let i = 0; i < projects.length; i += 1) {
      r -= weights[i] ?? 0
      if (r <= 0) return projects[i] ?? 'proj-01'
    }
    return projects.at(-1) ?? 'proj-01'
  }
  const sources = ['host-a', 'host-b', 'ci-runner', 'export']
  const day = 86_400_000
  const today = Math.floor(asOf / day) * day
  const anchor = Math.floor(asOf / 3_600_000) * 3_600_000
  const from = today - 364 * day
  const plan: RunPlan[] = Array.from({ length: runs }, (_, i) => {
    const roll = next()
    // One real profile's split: Claude Code 50%, Codex 41%, Antigravity 9%.
    const runner: Runner = roll < 0.5 ? 'claude_code' : roll < 0.91 ? 'codex' : 'agy'
    const models = TEAM_MODELS[runner]
    const startedAt = Math.min(startIn(from, 365, next), asOf)
    return {
      runner,
      source: sources[Math.floor(next() * sources.length)] ?? 'host-a',
      project: pick(),
      model: models[Math.floor(next() * models.length)] ?? 'claude-opus-5',
      // Keep deterministic recent anchors in each range, even for a one-run check.
      startedAt: i === 0 ? anchor - 60_000 : i === 1 ? anchor - 2 * day : i === 2 ? anchor - 14 * day : startedAt,
      tokenScale: (MEDIAN_TOKENS * logNormal(next, TOKEN_SIGMA)) / TEMPLATE_TOKENS[runner],
      subAgents: runner === 'claude_code' && next() < 0.2,
    }
  })
  // One generated run has a stable searchable title and file fixture for the search workload.
  const searchable = plan.findIndex((run) => run.runner === 'claude_code')
  const fixture = plan[searchable]
  if (fixture !== undefined) plan[searchable] = { ...fixture, shape: 'river-short' }
  return plan
}

// ---------------------------------------------------------------------------------------------
// Templates.

export interface Template {
  /** Paths under the runner root, with the text of each file. */
  readonly files: readonly { readonly path: string; readonly text: string; readonly subAgent: boolean }[]
  /** The template's start, epoch ms. */
  readonly startedAt: number
  /** The main model, swapped for the run's. */
  readonly models: readonly string[]
}

const TEMPLATE_UUID = '00000000-0000-4000-'
const TEMPLATE_CWD = '/home/dev/projects/example-app'
const TEMPLATE_SLUG = '-home-dev-projects-example-app'

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

export function templateOf(runner: Runner, fixtures = FIXTURES): Template {
  if (runner === 'claude_code') {
    const root = join(fixtures, 'claude')
    return {
      files: filesUnder(root).map((p) => ({ path: relative(root, p), text: readFileSync(p, 'utf8'), subAgent: p.includes('subagents') })),
      startedAt: Date.parse('2026-11-20T09:00:00.000Z'),
      models: ['claude-opus-5'],
    }
  }
  if (runner === 'codex') {
    const root = join(fixtures, 'codex')
    const main = filesUnder(root).find((p) => p.endsWith('0000000000d1.jsonl'))
    if (main === undefined) throw new Error('No Codex fixture run')
    return { files: [{ path: relative(root, main), text: readFileSync(main, 'utf8'), subAgent: false }], startedAt: Date.parse('2026-11-20T10:00:00.000Z'), models: ['gpt-6.2-sol'] }
  }
  const root = join(fixtures, 'agy')
  const main = filesUnder(root).find((p) => p.includes('0000000000e1'))
  if (main === undefined) throw new Error('No Antigravity fixture run')
  return { files: [{ path: relative(root, main), text: readFileSync(main, 'utf8'), subAgent: false }], startedAt: Date.parse('2026-12-02T09:00:00Z'), models: ['gemini-4-argon-high'] }
}

const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g
const EPOCH_SECONDS = /"(started_at|completed_at)":(\d{10})\b/g
// Keys with digits too: Claude's cache writes are `ephemeral_5m_input_tokens` and `ephemeral_1h_…`.
const TOKENS = /"([a-z0-9_]*tokens)":(\d+)/g
// Values only, after a colon: the key `"call_id"` starts with `call_` as well.
const PROVIDER_IDS = /:"(msg_|req_|toolu_|call_)([A-Za-z0-9_]+)"/g

const hex = (n: number, width: number): string => (n >>> 0).toString(16).padStart(width, '0').slice(-width)

/** One run's files: the template with this run's ids, folder, times, model and tokens. */
export function runFiles(plan: RunPlan, index: number, t: Template): { path: string; text: string }[] {
  const shift = plan.startedAt - t.startedAt
  // Ids keep the fixtures' placeholder form, all zeros up front, with the run's number next.
  // Run 0x4000 would get the fixtures' own `-4000-`, hence `MAX_RUNS`.
  const tag = `00000000-0000-${hex(index, 4)}-`
  const cwd = `/home/dev/projects/${plan.project}`
  const slug = cwd.replaceAll('/', '-')
  const rewrite = (text: string): string => {
    let out = text.replaceAll(TEMPLATE_UUID, tag).replaceAll(TEMPLATE_CWD, cwd)
    out = out.replace(ISO, (iso) => {
      const ms = Date.parse(iso) + shift
      const back = new Date(ms).toISOString()
      return iso.includes('.') ? back : back.replace(/\.\d{3}Z$/, 'Z')
    })
    out = out.replace(EPOCH_SECONDS, (_m, key: string, s: string) => `"${key}":${String(Number(s) + Math.round(shift / 1000))}`)
    out = out.replace(TOKENS, (_m, key: string, n: string) => `"${key}":${String(Math.max(0, Math.round(Number(n) * plan.tokenScale)))}`)
    out = out.replace(PROVIDER_IDS, (_m, kind: string, id: string) => `:"${kind}${id}${hex(index, 6)}"`)
    for (const m of t.models) out = out.replaceAll(`"model":"${m}"`, `"model":"${plan.model}"`)
    return out
  }
  return t.files
    .filter((f) => plan.subAgents || !f.subAgent)
    .map((f) => {
      let path = f.path.replaceAll(TEMPLATE_SLUG, slug).replaceAll(TEMPLATE_UUID, tag)
      if (plan.runner === 'codex') {
        const d = new Date(plan.startedAt).toISOString()
        const stamp = `${d.slice(0, 10)}T${d.slice(11, 19).replaceAll(':', '-')}`
        path = join(d.slice(0, 4), d.slice(5, 7), d.slice(8, 10), `rollout-${stamp}-${tag}8000-0000000000d1.jsonl`)
      }
      return { path, text: rewrite(f.text) }
    })
}

/** Where each runner's root sits in a source's folder, as on a real machine. */
export const ROOT_OF: Readonly<Record<Runner, string>> = {
  claude_code: join('.claude', 'projects'),
  codex: join('.codex', 'sessions'),
  agy: join('.gemini', 'antigravity-cli'),
}

export interface Manifest {
  readonly runs: number
  readonly byRunner: Readonly<Record<Runner, number>>
  readonly projects: number
  readonly files: number
  /** The `.jsonl` files among them: what the reader tracks (a sub-agent's `.meta.json` is not). */
  readonly transcripts: number
  /** Sub-agent transcripts written beside their runs. */
  readonly subAgents: number
  readonly bytes: number
  /** Every root that holds runs, relative to the corpus folder, with its source label. */
  readonly roots: readonly { readonly source: string; readonly runner: Runner; readonly path: string; readonly runs: number }[]
  /** The river-shaped runs, with what each holds; empty outside the spec dataset. */
  readonly rivers: readonly RiverStats[]
}

export const MANIFEST = 'corpus.json'
/** Run numbers fill the id's third group; from 0x4000 they would meet the fixtures' own ids. */
export const MAX_RUNS = 0x3fff

/** Writes `plan` under `out` and returns what it wrote. */
export function writeCorpus(out: string, plan: readonly RunPlan[], fixtures = FIXTURES): Manifest {
  if (plan.length > MAX_RUNS) throw new Error(`A corpus holds at most ${String(MAX_RUNS)} runs`)
  const templates: Record<Runner, Template> = { claude_code: templateOf('claude_code', fixtures), codex: templateOf('codex', fixtures), agy: templateOf('agy', fixtures) }
  let files = 0
  let subAgents = 0
  let transcripts = 0
  let bytes = 0
  const roots = new Map<string, { source: string; runner: Runner; path: string; runs: number }>()
  const byRunner: Record<Runner, number> = { claude_code: 0, codex: 0, agy: 0 }
  // `agy` keeps a session's folder in a SQLite file, not its transcript; with no row there the
  // reader takes it from `history.jsonl`, so each Antigravity root gets one line a run.
  const history = new Map<string, string[]>()
  const rivers: RiverStats[] = []
  plan.forEach((run, i) => {
    const rootPath = join(run.source, ROOT_OF[run.runner])
    const root = roots.get(rootPath) ?? { source: run.source, runner: run.runner, path: rootPath, runs: 0 }
    root.runs += 1
    roots.set(rootPath, root)
    byRunner[run.runner] += 1
    let written = runFiles(run, i + 1, templates[run.runner])
    if (run.shape !== undefined) {
      const river = riverRun(run, i + 1)
      rivers.push(river.stats)
      written = river.files
    }
    for (const f of written) {
      const target = join(out, rootPath, f.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, f.text)
      files += 1
      if (f.path.endsWith('.jsonl')) transcripts += 1
      if (f.path.includes('subagents') && f.path.endsWith('.jsonl')) subAgents += 1
      bytes += Buffer.byteLength(f.text)
      const session = /^brain[\\/]([^\\/]+)[\\/]/.exec(f.path)?.[1]
      if (run.runner === 'agy' && session !== undefined) {
        const line = JSON.stringify({ conversationId: session, workspace: `/home/dev/projects/${run.project}`, timestamp: run.startedAt })
        history.set(rootPath, [...(history.get(rootPath) ?? []), line])
      }
    }
  })
  for (const [rootPath, lines] of history) {
    const text = `${lines.join('\n')}\n`
    writeFileSync(join(out, rootPath, 'history.jsonl'), text)
    files += 1
    bytes += Buffer.byteLength(text)
  }
  const manifest: Manifest = {
    runs: plan.length,
    byRunner,
    projects: new Set(plan.map((r) => r.project)).size,
    files,
    transcripts,
    subAgents,
    bytes,
    roots: [...roots.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
    rivers,
  }
  writeFileSync(join(out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

function main(argv: readonly string[]): number {
  const at = argv.indexOf('--out')
  const out = at >= 0 ? argv[at + 1] : undefined
  if (out === undefined) {
    process.stderr.write('usage: node scripts/app-check-m2/corpus.ts --out <folder> [--runs 10000 | --spec-dataset]\n')
    return 2
  }
  const runsAt = argv.indexOf('--runs')
  const runs = runsAt >= 0 ? Number(argv[runsAt + 1]) : 10_000
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS) {
    process.stderr.write(`--runs takes a whole number from 1 to ${String(MAX_RUNS)}\n`)
    return 2
  }
  const t0 = performance.now()
  const plan = argv.includes('--spec-dataset') ? specPlan() : teamPlan(runs)
  const m = writeCorpus(out, plan)
  const secs = ((performance.now() - t0) / 1000).toFixed(1)
  process.stdout.write(
    `${String(m.runs)} runs (Claude Code ${String(m.byRunner.claude_code)}, Codex ${String(m.byRunner.codex)}, Antigravity ${String(m.byRunner.agy)}) in ${String(m.projects)} projects; ` +
      `${String(m.files)} files, ${String(m.subAgents)} sub-agents, ${(m.bytes / 1e6).toFixed(1)} MB; ${secs} s\n`,
  )
  for (const r of m.rivers) {
    const wall = r.wallMs >= 86_400_000 ? `${(r.wallMs / 86_400_000).toFixed(1)} days` : `${String(Math.round(r.wallMs / 60_000))} min`
    process.stdout.write(
      `${r.shape} (${r.project}, ${new Date(r.startedAt).toISOString().slice(0, 16)}Z): ${String(r.steps)} steps, ${String(r.subAgents)} sub-agents ` +
        `(${String(r.blockingSubAgents)} blocking), ${String(r.waits)} waits, ${String(r.turns)} turns, ${wall}\n`,
    )
  }
  return 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2))
