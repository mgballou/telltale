// Two Claude Code runs shaped for the record screen, for the spec dataset.
//
// `river-short`: 72 minutes, 164 steps, two sub-agents, two
// waits for a person and one idle stretch of about 18 minutes. Sub-agent A blocks the main
// stream; sub-agent B runs beside it. `river-long`: 15 days of working
// hours, about 2,500 steps and about 190 sub-agents, with nights the River collapses.
//
// The times, the tool mix and tokens per step (from the context size) follow an earlier river
// sketch. Step counts:
// - long run, main steps per half-day 36-55 and 150 on the heavy day;
// - long run, 2-8 sub-agents per half-day, each trying up to eight start times, since one
//   may not start while the parent waits on a blocking sub-agent; this lands near 190;
// - short run, after the first wait: 5 steps, the background command, 9 and 9, so the run
//   holds exactly 164 steps.
// Titles, prompts, files and commands are fictional.
//
// How the package reads these:
// - a wait is the gap before a prompt a person typed, after the run's last activity;
// - the idle stretch is a background command and, 18 minutes later, a `<task-notification>`
//   record, which is not a typed prompt and so not a wait;
// - a sub-agent blocks when its parent makes no step while its spawn is open. A is a
//   foreground spawn the main stream waits on; B is a background spawn (`run_in_background`)
//   that returns at once, with main-stream steps while B runs.

import { join } from 'node:path'

import type { RunPlan } from './corpus.ts'
import { random } from './corpus.ts'

export type RiverShape = 'river-short' | 'river-long'

/** What the generator wrote, for a check to compare with what the reader reports. */
export interface RiverStats {
  readonly shape: RiverShape
  readonly sessionId: string
  readonly project: string
  readonly title: string
  /** Tool calls, main stream and sub-agents together, spawns included. */
  readonly steps: number
  readonly subAgents: number
  readonly blockingSubAgents: number
  readonly waits: number
  readonly turns: number
  readonly startedAt: number
  readonly wallMs: number
}

/** Short run: 20 Nov 2026, 21:39 UTC. Long run: 6 Nov 2026, 09:00 UTC, for 15 days. */
export const RIVER_START: Readonly<Record<RiverShape, number>> = {
  'river-short': Date.UTC(2026, 10, 20, 21, 39),
  'river-long': Date.UTC(2026, 10, 6, 9, 0),
}

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const hex = (n: number, width: number): string => (n >>> 0).toString(16).padStart(width, '0').slice(-width)

type Tool = 'Read' | 'Bash' | 'Edit' | 'WebSearch' | 'WebFetch'

interface Content {
  readonly files: readonly string[]
  readonly commands: readonly string[]
  readonly searches: readonly string[]
}

const CONTENT: Readonly<Record<RiverShape, Content>> = {
  'river-short': {
    files: ['src/invoices/pdf-render.ts', 'src/invoices/pdf-render.test.ts', 'src/invoices/line-tax.ts', 'fixtures/invoice-eu.jsonl', 'docs/invoices.md'],
    commands: ['pnpm test invoices', 'pnpm build', 'git diff --stat', 'pnpm lint src/invoices'],
    searches: ['pdfkit table row height', 'VAT per line invoice rounding rule'],
  },
  'river-long': {
    files: ['terraform/modules/queue/main.tf', 'terraform/envs/staging.tfvars', 'charts/worker/values.yaml', 'scripts/drain-workers.sh', 'docs/runbook-queues.md'],
    commands: ['terraform plan -var-file=envs/staging.tfvars', 'helm lint charts/worker', 'kubectl get pods -n workers', 'git diff --stat'],
    searches: ['queue consumer graceful drain', 'helm values per environment overlay'],
  },
}

interface Step {
  readonly at: number
  readonly dur: number
  readonly tool: Tool | 'Agent'
  readonly input: Readonly<Record<string, unknown>>
  readonly result: string
  readonly tokens: number
  /** A sub-agent this step spawns. */
  readonly spawn?: Sub
}

interface Sub {
  readonly id: number
  readonly start: number
  readonly end: number
  readonly blocking: boolean
  readonly description: string
  readonly prompt: string
  readonly steps: Step[]
}

/** A line of the main stream that is not a step. */
interface Mark {
  readonly at: number
  readonly kind: 'prompt' | 'reply' | 'notification'
  readonly text: string
}

class Builder {
  readonly main: Step[] = []
  readonly subs: Sub[] = []
  readonly marks: Mark[] = []

  readonly shape: RiverShape
  readonly cwd: string
  readonly next: () => number

  constructor(shape: RiverShape, cwd: string, next: () => number) {
    this.shape = shape
    this.cwd = cwd
    this.next = next
  }

  /** Tokens per step track the context size: about 25K on the short run, 240K on the long. */
  tokens(): number {
    const r = this.next
    const median = this.shape === 'river-long' ? 240_000 : 25_000
    return Math.round(Math.exp(Math.log(median) + 1.1 * (r() + r() + r() - 1.5) * 1.6))
  }

  /** One step of the mix: read 26%, command 23%, edit 37%, web 14%. */
  step(at: number, dur: number): Step {
    const c = CONTENT[this.shape]
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(this.next() * xs.length)] ?? (xs[0] as T)
    const roll = this.next()
    const file = `${this.cwd}/${pick(c.files)}`
    const tokens = this.tokens()
    if (roll < 0.26) return { at, dur, tool: 'Read', input: { file_path: file }, result: 'export const total = 1', tokens }
    if (roll < 0.49) return { at, dur, tool: 'Bash', input: { command: pick(c.commands), description: 'check the change' }, result: 'ok', tokens }
    if (roll < 0.86) return { at, dur, tool: 'Edit', input: { file_path: file, old_string: 'const a = 1', new_string: 'const a = 2' }, result: `The file ${file} has been updated.`, tokens }
    if (roll < 0.93) return { at, dur, tool: 'WebSearch', input: { query: pick(c.searches) }, result: 'Three results.', tokens }
    return { at, dur, tool: 'WebFetch', input: { url: 'https://docs.example.com/guide', prompt: 'Summarize the steps.' }, result: 'The guide has four steps.', tokens }
  }

  /** `n` main-stream steps spread between `start` and `end`, in gentle bursts. */
  stream(start: number, end: number, n: number, into: Step[] = this.main): void {
    const avg = (end - start) / n
    let t = start
    for (let i = 0; i < n; i += 1) {
      t += avg * (0.2 + 1.6 * this.next())
      if (t >= end) t = end - (n - i) * 1000
      const dur = Math.round(Math.min(avg * 0.6, 200 + this.next() * 6000))
      into.push(this.step(Math.round(t), dur))
    }
  }

  /** A sub-agent with `n` steps from `start` to `end`, spawned from the main stream at `start`. */
  sub(start: number, end: number, n: number, blocking: boolean, description: string, prompt: string): Sub {
    const sub: Sub = { id: this.subs.length + 1, start, end, blocking, description, prompt, steps: [] }
    const avg = (end - start - 2 * SEC) / n
    let t = start + SEC
    for (let i = 0; i < n; i += 1) {
      t += avg * (0.3 + 1.4 * this.next())
      const at = Math.round(Math.min(t, end - (n - i) * 500))
      sub.steps.push(this.step(at, Math.round(Math.min(avg * 0.5, 4000))))
    }
    sub.steps.sort((a, b) => a.at - b.at)
    this.subs.push(sub)
    // A foreground spawn answers when the sub-agent ends; a background one at once.
    const dur = blocking ? end - start : SEC
    this.main.push({ at: start, dur, tool: 'Agent', input: { subagent_type: 'general-purpose', description, prompt, ...(blocking ? {} : { run_in_background: true }) }, result: 'Done.', tokens: 900, spawn: sub })
    return sub
  }

  mark(at: number, kind: Mark['kind'], text: string): void {
    this.marks.push({ at, kind, text })
  }
}

function shortRun(b: Builder, t0: number): string {
  const at = (h: number, m: number, s = 0): number => t0 + ((h - 21) * 60 + (m - 39)) * MIN + s * SEC
  const title = 'Plan invoice PDFs to list the tax on every line, not only in the total.'
  b.mark(at(21, 39), 'prompt', title)
  b.stream(at(21, 39, 5), at(21, 51, 50), 16)
  b.sub(at(21, 52), at(22, 4), 61, true, 'find where tax is summed', 'Find every place the invoice PDF adds up tax, and list them.')
  b.stream(at(22, 4, 5), at(22, 16), 24)
  b.mark(at(22, 16, 8), 'reply', 'Each line now shows its tax. Zero-rated invoices change layout too; keep the old one there?')
  b.mark(at(22, 17, 20), 'prompt', 'Yes, keep the old layout for zero-rated invoices.')
  b.stream(at(22, 17, 25), at(22, 19, 55), 5)
  // The idle stretch: a background build, then nothing until it reports 18 minutes later.
  b.main.push({ at: at(22, 20), dur: SEC, tool: 'Bash', input: { command: 'pnpm test --all', description: 'run every test', run_in_background: true }, result: 'Command running in background with ID: b1', tokens: b.tokens() })
  b.mark(at(22, 20, 5), 'reply', 'The full test run is going in the background; I will look when it reports.')
  b.mark(at(22, 38), 'notification', '<task-notification>Background command b1 finished: 412 passed.</task-notification>')
  b.mark(at(22, 38, 2), 'reply', 'All 412 pass. Next, the rounding check.')
  b.stream(at(22, 38, 5), at(22, 47, 50), 9)
  b.sub(at(22, 40), at(22, 46), 37, false, 'check rounding in totals', 'Check that line tax rounding adds up to the invoice total.')
  b.mark(at(22, 46, 2), 'notification', '<task-notification>Agent "check rounding in totals" finished.</task-notification>')
  b.mark(at(22, 48), 'reply', 'Rounding holds: line tax sums to the total on every fixture.')
  b.mark(at(22, 48, 24), 'prompt', 'Looks right. Run the invoice tests once more.')
  b.stream(at(22, 48, 30), at(22, 50, 55), 9)
  b.mark(at(22, 51), 'reply', 'All invoice tests pass.')
  return title
}

const SERVICES = ['mailer', 'exports', 'thumbnails', 'reports', 'ledger', 'scheduler', 'search-indexer', 'audit-log']

function longRun(b: Builder, t0: number): string {
  const title = 'Move the worker fleet onto the new queue cluster, one service at a time.'
  let first = true
  for (let d = 0; d < 16; d += 1) {
    const day = t0 - 9 * HOUR + d * DAY
    const heavy = d === 6
    const quiet = d === 3 || d === 9
    for (const [a, z] of [
      [9, 12.5],
      [13.5, 19],
    ] as const) {
      const s = day + a * HOUR
      const e = day + z * HOUR
      const service = SERVICES[(2 * d + (a > 12 ? 1 : 0)) % SERVICES.length] ?? 'mailer'
      b.mark(s, 'prompt', first ? title : a > 12 ? `Back. Carry on with the ${service} workers.` : `Next: move the ${service} workers and drain the old queue.`)
      first = false
      const k = quiet ? 1 : heavy ? 25 : 2 + Math.floor(b.next() * 7)
      const subs: Sub[] = []
      // A spawn is a step of the parent, so none may start while the parent waits on a
      // blocking sub-agent, and a blocking one may not cover an earlier spawn. Each sub-agent
      // tries a few start times before it gives up.
      const within = (t: number, from: number, to: number): boolean => t >= from - SEC && t <= to + SEC
      for (let i = 0; i < k; i += 1) {
        const len = Math.round((8 + b.next() * 40) * MIN)
        const blocking = b.next() < 0.3
        const n = 2 + Math.floor(b.next() * 9)
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const start = Math.round(s + 2 * MIN + b.next() * (e - s - HOUR))
          if (subs.some((x) => x.blocking && within(start, x.start, x.end))) continue
          if (blocking && subs.some((x) => within(x.start, start, start + len))) continue
          subs.push(b.sub(start, start + len, n, blocking, `check the ${service} config`, `Check the ${service} worker config against the new queue cluster.`))
          break
        }
      }
      const steps: Step[] = []
      b.stream(s + 5 * SEC, e - MIN, quiet ? 18 : heavy ? 150 : 36 + Math.floor(b.next() * 20), steps)
      // The main stream makes no step while it waits on a blocking sub-agent.
      for (const st of steps) if (!subs.some((x) => x.blocking && st.at >= x.start - SEC && st.at <= x.end + SEC)) b.main.push(st)
      b.mark(e, 'reply', `Stopping here: the ${service} workers are on the new cluster.`)
    }
  }
  return title
}

/** One river-shaped run's files and what they hold. */
export function riverRun(plan: RunPlan, index: number): { readonly files: { path: string; text: string }[]; readonly stats: RiverStats } {
  const shape = plan.shape
  if (shape === undefined) throw new Error('riverRun takes a plan with a shape')
  const cwd = `/home/dev/projects/${plan.project}`
  const slug = cwd.replaceAll('/', '-')
  const tag = `00000000-0000-${hex(index, 4)}`
  const sessionId = `${tag}-8000-000000000101`
  // Seeded by shape alone, so a run is the same wherever it sits in a plan; only its ids move.
  const b = new Builder(shape, cwd, random(shape === 'river-long' ? 6_007 : 6_006))
  const title = shape === 'river-short' ? shortRun(b, plan.startedAt) : longRun(b, plan.startedAt)

  let n = 0
  const uuid = (): string => `${tag}-9000-${hex((n += 1), 12)}`
  const callId = (): string => `R${hex(index, 4)}${hex((n += 1), 8)}`
  const agentId = (sub: Sub): string => `a${hex(index, 4)}${hex(sub.id, 12)}`
  const iso = (t: number): string => new Date(t).toISOString()
  const base = (at: number, sidechain: boolean, sub: Sub | null): Record<string, unknown> => ({
    parentUuid: null,
    isSidechain: sidechain,
    userType: 'external',
    cwd,
    sessionId,
    version: '2.9.0',
    gitBranch: 'main',
    entrypoint: 'cli',
    uuid: uuid(),
    timestamp: iso(at),
    ...(sub === null ? {} : { agentId: agentId(sub) }),
  })
  const usage = (tokens: number): Record<string, unknown> => {
    const write = Math.round(tokens * 0.05)
    return {
      input_tokens: 3,
      output_tokens: Math.round(tokens * 0.02),
      cache_read_input_tokens: Math.round(tokens * 0.93),
      cache_creation_input_tokens: write,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write },
    }
  }
  const assistant = (at: number, content: unknown, tokens: number, sub: Sub | null): [number, string] => {
    const id = callId()
    return [at, JSON.stringify({ ...base(at, sub !== null, sub), type: 'assistant', requestId: `req_${id}`, message: { model: plan.model, id: `msg_${id}`, type: 'message', role: 'assistant', content, stop_reason: null, usage: usage(tokens) } })]
  }
  /** The lines of one step: the call, then its result. */
  const stepLines = (s: Step, sub: Sub | null): [number, string][] => {
    const id = `toolu_${callId()}`
    const call = assistant(s.at, [{ type: 'tool_use', id, name: s.tool, input: s.input }], s.tokens, sub)
    const done = s.at + Math.max(1, s.dur)
    const extra = s.spawn === undefined ? {} : { toolUseResult: { status: s.spawn.blocking ? 'completed' : 'async_launched', agentId: agentId(s.spawn) } }
    const result: [number, string] = [done, JSON.stringify({ ...base(done, sub !== null, sub), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: s.result }] }, ...extra })]
    return [call, result]
  }
  const ordered = (lines: [number, string][]): string => `${lines.sort((x, y) => x[0] - y[0]).map(([, l]) => l).join('\n')}\n`

  const main: [number, string][] = []
  for (const m of b.marks) {
    if (m.kind === 'reply') main.push(assistant(m.at, [{ type: 'text', text: m.text }], b.tokens(), null))
    else main.push([m.at, JSON.stringify({ ...base(m.at, false, null), type: 'user', message: { role: 'user', content: m.text } })])
  }
  for (const s of b.main) main.push(...stepLines(s, null))
  const head = JSON.stringify({ type: 'permission-mode', permissionMode: 'default', sessionId })
  const files = [{ path: join(slug, `${sessionId}.jsonl`), text: `${head}\n${ordered(main)}` }]
  for (const sub of b.subs) {
    const lines: [number, string][] = [[sub.start + 1, JSON.stringify({ ...base(sub.start + 1, true, sub), type: 'user', message: { role: 'user', content: sub.prompt } })]]
    for (const s of sub.steps) lines.push(...stepLines(s, sub))
    const last = Math.max(...sub.steps.map((s) => s.at + Math.max(1, s.dur)), sub.start + 2)
    const endAt = Math.max(sub.end - 1, last + 1)
    lines.push(assistant(endAt, [{ type: 'text', text: 'Done.' }], b.tokens(), sub))
    const dir = join(slug, sessionId, 'subagents')
    files.push({ path: join(dir, `agent-${agentId(sub)}.jsonl`), text: ordered(lines) })
    files.push({ path: join(dir, `agent-${agentId(sub)}.meta.json`), text: `${JSON.stringify({ agentType: 'general-purpose', description: sub.description })}\n` })
  }

  const prompts = b.marks.filter((m) => m.kind === 'prompt')
  const times = [...b.marks.map((m) => m.at), ...b.main.map((s) => s.at + s.dur), ...b.subs.map((s) => s.end)]
  const stats: RiverStats = {
    shape,
    sessionId,
    project: plan.project,
    title,
    steps: b.main.length + b.subs.reduce((n, s) => n + s.steps.length, 0),
    subAgents: b.subs.length,
    // The package's rule: a sub-agent blocks when the parent makes no step
    // while its spawn is open, which a background one can do by chance.
    blockingSubAgents: b.subs.filter((sub) => sub.blocking || !b.main.some((st) => st.spawn !== sub && st.at > sub.start && st.at <= sub.end)).length,
    waits: prompts.length - 1,
    turns: prompts.length,
    startedAt: plan.startedAt,
    wallMs: Math.max(...times) - plan.startedAt,
  }
  return { files, stats }
}
