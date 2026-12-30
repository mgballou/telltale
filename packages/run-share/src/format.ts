/**
 * The format of a shared run. The app builds one and the server accepts nothing else.
 *
 * Each field is a number, a boolean or a word from a list, so there is no field that free
 * text could sit in. Every object is strict: a field not named here is refused.
 */

import { RUNNER_KINDS, TOOL_CATEGORIES } from 'agent-logs'
import { z } from 'zod'

import { isSharedModel, SHARED_TOOLS } from './names.js'

export const FORMAT_VERSION = 1

/** The longest lists a summary may hold. */
export const LIMITS = { steps: 20_000, lanes: 500, waits: 2_000, idleGaps: 2_000, models: 40 } as const

/** Ten years: past any run, and far inside what a number holds exactly. */
const MAX_MS = 10 * 366 * 24 * 60 * 60 * 1000
/** The last instant of the year 9999. */
const MAX_INSTANT = 253_402_300_799_999
const MAX_TOKENS = 1e15
const MAX_DOLLARS = 1e9

const whole = (max: number, orElse = '') => {
  const error = `a whole number from 0 to ${String(max)}${orElse}`
  return z.int({ error }).min(0, { error }).max(max, { error })
}

/** Each list and fixed word says its own rule, because the rule goes back to the sender. */
const oneOf = <const T extends readonly [string, ...string[]]>(words: T) =>
  z.enum(words, { error: words.length > 8 ? 'a name on the shared list' : `one of ${words.join(', ')}` })

const flag = z.boolean({ error: 'true or false' })
const strict = <T extends z.core.$ZodLooseShape>(shape: T) =>
  z.strictObject(shape, {
    error: (issue) => (issue.code === 'unrecognized_keys' ? 'not a field of this format' : 'an object'),
  })
const list = <T extends z.core.SomeType>(item: T, max: number) => {
  const error = `a list of at most ${String(max)}`
  return z.array(item, { error }).max(max, { error })
}

/** A sum of money kept to a millionth of a dollar, so one amount has one spelling. */
export const roundedDollars = (dollars: number): number => Math.round(dollars * 1e6) / 1e6

const DOLLARS_RULE = `dollars from 0 to ${String(MAX_DOLLARS)}, to 6 decimal places`
const dollars = z
  .number({ error: DOLLARS_RULE })
  .refine((n) => n >= 0 && n <= MAX_DOLLARS && roundedDollars(n) === n, { error: DOLLARS_RULE })

const DATE_RULE = 'a date as YYYY-MM-DD, or null'
/** The day the prices were read. Null when the estimate does not say. */
const pricesAsOf = z.nullable(z.iso.date({ error: DATE_RULE }))

/** Tokens by kind. A log with no counts says so, and never reads as zero. */
const tokens = z.discriminatedUnion(
  'kind',
  [
    strict({
      kind: z.literal('measured'),
      input: whole(MAX_TOKENS),
      output: whole(MAX_TOKENS),
      cacheRead: whole(MAX_TOKENS),
      cacheWrite: whole(MAX_TOKENS),
    }),
    strict({ kind: z.literal('unmeasured') }),
  ],
  { error: 'tokens of kind measured or unmeasured' },
)

/** The estimate. `partial` leaves out `unpriced` sessions, whose models have no known price. */
const cost = z.discriminatedUnion(
  'kind',
  [
    strict({ kind: z.literal('priced'), dollars, pricesAsOf }),
    strict({ kind: z.literal('partial'), dollars, unpriced: whole(LIMITS.lanes + 1), pricesAsOf }),
    strict({ kind: z.literal('unpriced'), pricesAsOf }),
    strict({ kind: z.literal('unmeasured') }),
  ],
  { error: 'a cost of kind priced, partial, unpriced or unmeasured' },
)

/** `at` is milliseconds from the start of the run, and `ms` is a length. */
const span = { at: whole(MAX_MS), ms: whole(MAX_MS) }

const MODEL_RULE = 'a known model name, or Other model'

export const shareSummarySchema = strict({
  version: z.literal(FORMAT_VERSION, { error: `the number ${String(FORMAT_VERSION)}` }),
  runner: oneOf(RUNNER_KINDS),
  /** The model that made the most calls first. */
  models: list(z.string({ error: MODEL_RULE }).refine(isSharedModel, { error: MODEL_RULE }), LIMITS.models),
  /** Milliseconds since 1970. */
  startedAt: whole(MAX_INSTANT),
  wallMs: whole(MAX_MS),
  activeMs: whole(MAX_MS),
  tokens,
  cost,
  /** Sub-agents, in the order they started. The first is lane 1; lane 0 is the main agent. */
  lanes: list(strict({ ...span, tokens, cost }), LIMITS.lanes),
  /** Tool calls in time order. `ms` is null for a call the log never closed. */
  steps: list(
    strict({
      lane: whole(LIMITS.lanes),
      at: span.at,
      ms: z.nullable(whole(MAX_MS, ', or null')),
      category: oneOf(TOOL_CATEGORIES),
      tool: oneOf(SHARED_TOOLS),
      failed: flag,
    }),
    LIMITS.steps,
  ),
  /** Times the agent waited for a person. */
  waits: list(strict(span), LIMITS.waits),
  /** Stretches where nothing in the run moved. One can hold a wait. */
  idleGaps: list(strict(span), LIMITS.idleGaps),
})

export type ShareSummary = z.infer<typeof shareSummarySchema>
export type SharedStep = ShareSummary['steps'][number]
export type SharedLane = ShareSummary['lanes'][number]
export type SharedSpan = ShareSummary['waits'][number]
export type SharedTokens = ShareSummary['tokens']
export type SharedCost = ShareSummary['cost']
export type { RunnerKind } from 'agent-logs'

/** Why a summary was refused: which field, what it held (cut short), and the rule it broke. */
export interface Refusal {
  readonly field: string
  readonly value: string
  readonly rule: string
}

export type ReadSummary =
  | { readonly ok: true; readonly summary: ShareSummary }
  | { readonly ok: false; readonly refusal: Refusal }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)

function shown(value: unknown): string {
  if (value === undefined) return 'missing'
  try {
    return cut(JSON.stringify(value), 40)
  } catch {
    // The parser takes any depth, but writing the value out again runs off the stack.
    return 'a value nested too deep to show'
  }
}

/** `steps[3].tool`. A key is the sender's own text, so each one is cut too. */
const fieldOf = (path: readonly PropertyKey[]): string =>
  path.reduce<string>((name, key) => {
    if (typeof key === 'number') return `${name}[${String(key)}]`
    const word = cut(String(key), 40)
    return name === '' ? word : `${name}.${word}`
  }, '')

const valueAt = (value: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>((at, key) => {
    if (Array.isArray(at) && typeof key === 'number') return at[key]
    return isRecord(at) && typeof key === 'string' && Object.hasOwn(at, key) ? at[key] : undefined
  }, value)

const LISTS = ['steps', 'lanes', 'waits', 'idleGaps', 'models'] as const

/** Checks a value from outside against the format. */
export function readShareSummary(value: unknown): ReadSummary {
  // Lengths first: a list far past its limit costs nothing more than this look.
  if (isRecord(value)) {
    for (const field of LISTS) {
      const held = value[field]
      if (Array.isArray(held) && held.length > LIMITS[field]) {
        const refusal = { field, value: `${String(held.length)} items`, rule: `a list of at most ${String(LIMITS[field])}` }
        return { ok: false, refusal }
      }
    }
  }
  const read = shareSummarySchema.safeParse(value)
  if (!read.success) {
    const issue = read.error.issues[0]
    if (issue === undefined) return { ok: false, refusal: { field: 'summary', value: shown(value), rule: 'a run summary' } }
    const path = issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0] ?? ''] : issue.path
    const refusal = { field: fieldOf(path) || 'summary', value: shown(valueAt(value, path)), rule: issue.message }
    return { ok: false, refusal }
  }
  const { lanes, steps } = read.data
  const stray = steps.findIndex((step) => step.lane > lanes.length)
  if (stray >= 0) {
    const refusal = {
      field: `steps[${String(stray)}].lane`,
      value: shown(steps[stray]?.lane),
      rule: `a lane this summary has, 0 to ${String(lanes.length)}`,
    }
    return { ok: false, refusal }
  }
  return { ok: true, summary: read.data }
}
