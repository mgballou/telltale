// The Table gallery's rows as plain data; its columns and Tab stops are in gallery-ids.ts.
// `gallery-table.tsx` renders from it, and `scripts/app-check/checks/table.ts` imports it under
// Windows Node to know what to expect. Keep it free of React and browser calls.
//
// Every row is generated from a fixed seed, so each run of the check sees the same 3,120 steps.
// Titles, paths and machine names are fictional; nothing here comes from a real log.

export type ToolName = 'Read' | 'Command' | 'Edit' | 'Web' | 'Agent'

export interface GalleryStep {
  readonly id: string
  readonly kind: 'step' | 'wait'
  /** Position in the run, 1-based, counting waits; the default order. */
  readonly order: number
  /** Step number, or null for a wait (`—` in the `#` column). */
  readonly sequence: number | null
  /** Seconds after the run's start. */
  readonly startedAt: number
  readonly tool: ToolName | null
  readonly tokens: number | null
  /** Dollars, or null when the model has no price. */
  readonly costShare: number | null
  readonly summary: string
  readonly isError: boolean
}

export type GalleryCost =
  | { readonly kind: 'priced'; readonly dollars: number }
  | { readonly kind: 'unpriced'; readonly partialDollars?: number; readonly unpricedSteps: number; readonly reason: string }

export interface GalleryRun {
  readonly id: string
  /** Minutes since 1 Nov 2026 00:00 UTC. */
  readonly startedAt: number
  readonly title: string
  readonly model: string
  readonly source: string
  /** Seconds. */
  readonly wall: number
  readonly tokens: number
  readonly cost: GalleryCost
}

/** mulberry32: a small seeded generator, so the rows never change between runs. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rand: () => number, list: readonly T[]): T {
  const item = list[Math.floor(rand() * list.length)]
  if (item === undefined) throw new Error('pick from an empty list')
  return item
}

const FILES = [
  'src/webhooks/sender.ts',
  'src/webhooks/sender.test.ts',
  'src/webhooks/retry.ts',
  'src/billing/invoice.ts',
  'src/billing/proration.ts',
  'src/stripe/signature.ts',
  'src/jobs/backfill.ts',
  'docs/webhooks.md',
] as const

const SUMMARIES: Record<ToolName, readonly ((file: string) => string)[]> = {
  Read: [(f) => `read ${f}`],
  Edit: [
    (f) => `update retry logic in ${f.split('/').pop() ?? f}`,
    () => 'add retry with exponential backoff',
    (f) => `edit ${f}`,
  ],
  Command: [() => 'pnpm test webhooks', () => 'pnpm typecheck', () => 'git diff --stat', () => 'pnpm test billing'],
  Web: [() => 'search stripe webhook retry headers', () => 'fetch docs.stripe.com/webhooks'],
  Agent: [() => 'sub-agent: review invoice tests', () => 'sub-agent: scan proration edge cases'],
}

const TOOL_WEIGHTS: readonly [ToolName, number][] = [
  ['Read', 0.32],
  ['Edit', 0.3],
  ['Command', 0.26],
  ['Web', 0.1],
  ['Agent', 0.02],
]

function weightedTool(rand: () => number): ToolName {
  let r = rand()
  for (const [tool, w] of TOOL_WEIGHTS) {
    if (r < w) return tool
    r -= w
  }
  return 'Read'
}

/** Dollars per token for the sample's one model; illustrative, not a price table. */
const SAMPLE_RATE = 0.0000062

/** `count` rows (3,120 in the gallery) of one long fictional run: steps with a wait on a person every so often. */
export function makeSteps(count: number): GalleryStep[] {
  const rand = seeded(20261130)
  const out: GalleryStep[] = []
  let t = 0
  let sequence = 0
  for (let order = 1; order <= count; order += 1) {
    const isWait = order > 3 && rand() < 0.018
    if (isWait) {
      const waited = 20 + Math.floor(rand() * 600)
      out.push({
        id: `w${String(order)}`,
        kind: 'wait',
        order,
        sequence: null,
        startedAt: t,
        tool: null,
        tokens: null,
        costShare: null,
        summary: `waited on you ${formatDuration(waited)}`,
        isError: false,
      })
      t += waited
      continue
    }
    sequence += 1
    const tool = weightedTool(rand)
    const tokens = tool === 'Command' ? 3000 + Math.floor(rand() * 14000) : 600 + Math.floor(rand() * 9000)
    // About one step in sixty has no price (a model missing from the table), so `—` shows up.
    const priced = rand() > 0.017
    out.push({
      id: `s${String(sequence)}`,
      kind: 'step',
      order,
      sequence,
      startedAt: t,
      tool,
      tokens,
      costShare: priced ? Math.round(tokens * SAMPLE_RATE * 10000) / 10000 : null,
      summary: pick(rand, SUMMARIES[tool])(pick(rand, FILES)),
      isError: tool === 'Command' && rand() < 0.12,
    })
    t += 2 + Math.floor(rand() * 38)
  }
  return out
}

const TITLES = [
  'Add retry to webhook sender',
  'Fix invoice idempotency issue',
  'Add usage-based proration logic',
  'Investigate payment failures',
  'Update Stripe webhook signature handling',
  'Add invoice PDF generation',
  'Clean up stale subscriptions',
  'Backfill missing billing events',
] as const

const MODELS = ['claude-opus', 'gpt-6-luna', 'claude-sonnet'] as const
const SOURCES = ['dana-mbp', 'ci-vm-02'] as const

/** 48 runs of the fictional billing-api project, newest first. */
export function makeRuns(count: number): GalleryRun[] {
  const rand = seeded(20261120)
  const out: GalleryRun[] = []
  // Nov 20 21:39 UTC, the newest run.
  let started = 19 * 1440 + 21 * 60 + 39
  for (let i = 0; i < count; i += 1) {
    const title = TITLES[i % TITLES.length] ?? 'Untitled run'
    const model = pick(rand, MODELS)
    const tokens = 400_000 + Math.floor(rand() * 9_000_000)
    // Whole minutes, as the runs table shows them (`1h 12m`, `54m`).
    const wall = 60 * (10 + Math.floor(rand() * 150))
    const dollars = Math.round(tokens * 0.00000078 * 100) / 100
    let cost: GalleryCost = { kind: 'priced', dollars }
    if (i === 5) cost = { kind: 'unpriced', partialDollars: Math.round(dollars * 60) / 100, unpricedSteps: 3, reason: 'Three steps used a model with no price' }
    if (i === 9) cost = { kind: 'unpriced', unpricedSteps: 41, reason: 'gpt-6-luna-preview has no price' }
    out.push({ id: `run-${String(i + 1)}`, startedAt: started, title, model, source: pick(rand, SOURCES), wall, tokens, cost })
    started -= 40 + Math.floor(rand() * 160)
  }
  return out
}

// ---- formatting --------------------------------------------------------------------------------

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  if (h > 0) return `${String(h)}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return s === 0 ? `${String(m)}m` : `${String(m)}m ${String(s)}s`
  return `${String(s)}s`
}

/** Seconds after the run's start as the wall clock, the run having begun at 21:39:00. */
export function formatClock(secondsIn: number): string {
  const total = (21 * 3600 + 39 * 60 + secondsIn) % 86400
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(Math.floor(total / 3600))}:${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`
}

const MONTH_DAY = (minutes: number) => `Nov ${String(Math.floor(minutes / 1440) + 1)}`

export function formatStarted(minutes: number): string {
  const inDay = minutes % 1440
  return `${MONTH_DAY(minutes)} ${String(Math.floor(inDay / 60)).padStart(2, '0')}:${String(inDay % 60).padStart(2, '0')}`
}

export function formatTokensShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}

export function formatDollars(n: number): string {
  return n < 0.1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`
}
