/**
 * The pricing table, lifted from `helm-core/packages/harness/src/pricing.ts`
 * together with **both of the warnings its header records**, then reconciled
 * against Wickmere's `scripts/wickmere_cost.py` and extended with dated Codex/OpenAI
 * list prices.
 *
 * > **One API call writes several records.** A response containing thinking,
 * > text and two tool calls is four assistant records, each carrying the *same*
 * > usage block. Summing records instead of API calls inflated one measured
 * > session by **82%**. Deduplicate on `message.id`.
 *
 * > **Cache tokens are not input tokens.** A long agent session is almost
 * > entirely cache reads, priced at a tenth of input, and cache writes, priced
 * > at 1.25× (five-minute TTL) or 2× (one-hour TTL). Claude Code writes
 * > one-hour entries. Pricing cache reads as input overstates a real session
 * > several times over.
 *
 * The first lives in the transcript reader, where the records are; the second
 * is the arithmetic below.
 *
 * **Every figure is an estimate.** These are list API prices read on the date
 * each row carries. A plan is a subscription, so no invoice matches them. The
 * UI labels every dollar figure `est.`.
 *
 * **Rates.** Input and output are the published per-million API rates. A Claude
 * row that states nothing else gets the documented multipliers applied to
 * input (0.1× read, 1.25× five-minute write, 2× one-hour write), which is how
 * the reference derives them rather than tabulating four numbers per model that
 * can drift apart.
 *
 * **Except where the provider broke the multiple.** Opus 5.5 reads its cache at
 * $0.20 against $4 input, a twentieth. Sonnet 5.5 reads at $0.10 against $2.
 * A row with only input and output would price every one of those reads at
 * double, and cache reads are most of a week's spend. So a row may state
 * `cacheRead` outright, and a row that does not keeps the multiple, to the bit.
 *
 * **Other providers state all four columns.** OpenAI bills cached input at its
 * own rate and has no cache-write charge, so a Codex row states `cacheRead` and
 * sets both write columns to zero. Without `cacheWrite5m` and `cacheWrite1h` on
 * the type, those columns would fall back to Claude's 1.25× and 2× multiples.
 *
 * **Gemini caches implicitly.** Google lists a cached-input rate and no write
 * charge, so a Gemini row states `cacheRead` and zero for both writes, as a
 * Codex row does. Antigravity names a model with an effort suffix
 * (`gemini-3.8-flash-high`), which `rateFor` strips.
 *
 * **A rate can change on a date.** Google lists Argon and 3.8 Flash at one
 * price now and double from a stated day. A row lists those `changes`, and
 * `priceUsageAt` applies the one in force when the call was made. `priceUsage`
 * has no time, so it reports such a model unpriced rather than pick a side.
 *
 * **An unpriced model is reported, never counted as free.** A model id with no
 * sourced rate is a finding, and a silent zero for it would be a defect. Models
 * left out on purpose, with the reason, are listed at the foot of the table.
 */

import type { Dollars, Instant } from './primitives.js'
import { dollars } from './primitives.js'

/** The date these rates were checked against their sources. */
export const PRICES_VERSION = '2026-12-11'

export interface ModelRate {
  /** Dollars per million input tokens. For Codex, the uncached share only. */
  readonly input: number
  /** Dollars per million output tokens. */
  readonly output: number
  /**
   * Dollars per million cache-read tokens, set only where the published rate is
   * not `CACHE_READ_MULTIPLE` of input. Absent, the multiple applies exactly as
   * it did before the field existed.
   */
  readonly cacheRead?: number
  /**
   * Dollars per million five-minute cache-write tokens. Absent, the Claude
   * multiple applies. A row with no cache-write charge states `0`.
   */
  readonly cacheWrite5m?: number
  /** Dollars per million one-hour cache-write tokens. Absent, the Claude multiple applies. */
  readonly cacheWrite1h?: number
  /** ISO date the rate was read from its source. */
  readonly asOf: string
  /** Where the rate came from, short enough for a tooltip. */
  readonly source: string
  /**
   * Published changes after `asOf`, in date order. Each takes effect at 00:00
   * UTC on its `from` date (the provider names a day, not a zone), and replaces
   * the rates it states.
   */
  readonly changes?: readonly RateChange[]
}

/** The rates a model moves to on a date. Unstated columns keep their earlier value. */
export interface RateChange {
  /** ISO date the change takes effect, at 00:00 UTC. */
  readonly from: string
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
}

/** Rows with no cache-write charge state zero rather than inheriting Claude's multiples. */
const NO_CACHE_WRITE = { cacheWrite5m: 0, cacheWrite1h: 0 } as const

const ANTHROPIC_PAGE = 'https://platform.claude.com/docs/en/about-claude/pricing'
const HELM_CORE = 'helm-core pricing.ts (6d8a2d7, 2026-08-23)'
const WICKMERE_TABLE =
  'wickmere model-orchestration-and-usage.md table, read 2026-09-14; wickmere_cost.py MODEL_RATES'
/** Google's paid Standard tier, per million tokens, read 2026-11-27. */
const GOOGLE_PAGE = 'https://aistudio.google.com/docs/pricing (Standard tier), read 2026-12-11'

/** OpenAI's Codex credit table runs 25 credits to the dollar: Astra's $10 input is 250 credits. */
const OPENAI_CREDITS =
  'learn.chatgpt.com/docs/pricing credits per million tokens ÷ 25 (matches each listed input and output)'

export const PRICES: Readonly<Record<string, ModelRate>> = {
  /* ---------------------------------------------------------- Anthropic -- */
  'claude-fable-5': { input: 10.0, output: 50.0, asOf: '2026-08-23', source: HELM_CORE },
  'claude-fable-5-1': {
    input: 10.0,
    output: 50.0,
    cacheRead: 0.25,
    asOf: '2026-09-14',
    source: WICKMERE_TABLE,
  },
  'claude-fable-5-2': {
    input: 8.0,
    output: 40.0,
    cacheRead: 0.2,
    cacheWrite5m: 10.0,
    cacheWrite1h: 16.0,
    asOf: '2026-12-11',
    source:
      'https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2, read 2026-12-11',
  },
  'claude-mythos-5': { input: 10.0, output: 50.0, asOf: '2026-08-23', source: HELM_CORE },
  'claude-opus-5-5': {
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    asOf: '2026-09-22',
    source: `${ANTHROPIC_PAGE}, read 2026-09-22; helm-core 080079f; wickmere_cost.py`,
  },
  'claude-opus-5': { input: 5.0, output: 25.0, asOf: '2026-09-14', source: WICKMERE_TABLE },
  'claude-opus-4-8': { input: 5.0, output: 25.0, asOf: '2026-08-23', source: HELM_CORE },
  'claude-opus-4-7': { input: 5.0, output: 25.0, asOf: '2026-08-23', source: HELM_CORE },
  'claude-opus-4-6': { input: 5.0, output: 25.0, asOf: '2026-09-14', source: WICKMERE_TABLE },
  /* helm-core priced this row 3 / 15 (2026-08-23). The Wickmere table read on
     14 September says 2 / 10 with a $0.20 cache read, which is the 0.1x multiple. */
  'claude-sonnet-5': { input: 2.0, output: 10.0, asOf: '2026-09-14', source: WICKMERE_TABLE },
  /* helm-core copied 3 / 15 onto this row on 28 September, with no new
     source. wickmere_cost.py (c8f51854, 2026-11-02) read the Anthropic page: 2 / 10,
     and a $0.10 cache read, a twentieth of input rather than a tenth. */
  'claude-sonnet-5-5': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    asOf: '2026-11-02',
    source: `${ANTHROPIC_PAGE}, read 2026-11-02; wickmere_cost.py c8f51854`,
  },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, asOf: '2026-08-23', source: HELM_CORE },
  /* Prompts up to 100K tokens. The page's >100K tier ($0.50 / $0.05 / $2.50) is
     not modeled, so a long Haiku prompt is underpriced. */
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    asOf: '2026-11-02',
    source: `${ANTHROPIC_PAGE}, read 2026-11-02; wickmere_cost.py c8f51854`,
  },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, asOf: '2026-09-14', source: WICKMERE_TABLE },

  /* ------------------------------------------------------ OpenAI / Codex -- */
  /* Cache read is OpenAI's cached input. Every row below is checked two ways:
     the credit table's uncached and output columns, divided by 25, equal the
     dollar input and output where a dollar page lists them. Astra's cached
     input is listed in dollars ($1.00) and equals 25 credits ÷ 25. */
  'gpt-6-luna': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-21',
    source: `wickmere plan-capacity-and-models-benchmarks.md (6 Luna 2.5 / 0.25 / 12.5 credits, $0.10 / $0.50), read 2026-11-21; ${OPENAI_CREDITS}`,
  },
  'gpt-6-sol': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.2,
    ...NO_CACHE_WRITE,
    asOf: '2026-10-03',
    source: `wickmere frontier-plan-vs-open-models.md (6 Sol 50 / 5 / 250 credits), read 2026-10-03; ${OPENAI_CREDITS}`,
  },
  'gpt-6.1-sol': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.2,
    ...NO_CACHE_WRITE,
    asOf: '2026-10-03',
    source: `wickmere frontier-plan-vs-open-models.md (6.1 Sol 50 / 5 / 250 credits), read 2026-10-03; ${OPENAI_CREDITS}`,
  },
  'gpt-6.2-sol': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-21',
    source: `wickmere plan-capacity-and-models-benchmarks.md (6.2 Sol 50 / 2.5 / 250 credits, $2 / $10), read 2026-11-21; ${OPENAI_CREDITS}`,
  },
  'gpt-6.1-terra': {
    input: 1.0,
    output: 5.0,
    cacheRead: 0.05,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-21',
    source: `wickmere plan-capacity-and-models-benchmarks.md (6.1 Terra 25 / 1.25 / 125 credits, $1 / $5), read 2026-11-21; ${OPENAI_CREDITS}`,
  },
  /* Astra bills $20 / $75 for a prompt over 272K tokens. That tier is not modeled. */
  'gpt-6-astra': {
    input: 10.0,
    output: 50.0,
    cacheRead: 1.0,
    ...NO_CACHE_WRITE,
    asOf: '2026-10-03',
    source: `wickmere what-sol-changes.md ($10 / $1 / $50, read 2026-09-22); frontier-plan-vs-open-models.md (250 / 25 / 1,250 credits, read 2026-10-03)`,
  },
  'gpt-6.2-astra': {
    input: 8.0,
    output: 40.0,
    cacheRead: 0.4,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-21',
    source: `wickmere plan-capacity-and-models-benchmarks.md (6.2 Astra 200 / 10 / 1,000 credits, $8 / $40), read 2026-11-21; ${OPENAI_CREDITS}`,
  },
  'gpt-5.6-luna': {
    input: 0.2,
    output: 1.2,
    cacheRead: 0.02,
    ...NO_CACHE_WRITE,
    asOf: '2026-10-03',
    source: `wickmere what-sol-changes.md ($0.20 / $0.02 / $1.20, read 2026-09-22); frontier-plan-vs-open-models.md (5 / 0.5 / 30 credits, read 2026-10-03)`,
  },
  'gpt-5.6-terra': {
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2,
    ...NO_CACHE_WRITE,
    asOf: '2026-09-22',
    source: 'wickmere what-sol-changes.md ($2 / $0.20 / $12, read 2026-09-22)',
  },
  /* OpenAI's model page prices cache writes at $6.25 for 30m and $12.50 for
     12h. The shared usage fields are named for Claude's 5m/1h slots, so these
     values occupy its short/long write slots. Prompts over 272K cost 2x input
     and 1.5x output; the current usage type has no context-length split. */
  'gpt-5.6-sol': {
    input: 5.0,
    output: 30.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 12.5,
    asOf: '2026-12-11',
    source: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol, read 2026-12-11',
  },

  /* ------------------------------------------------------------- Google -- */
  'gemini-4-hydrogen': {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-27',
    source: GOOGLE_PAGE,
  },
  'gemini-4-neon': {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.15,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-27',
    source: GOOGLE_PAGE,
  },
  /* $2 / $0.10 / $10 through 30 Nov 2026, then $4 / $0.20 / $20. */
  'gemini-4-argon': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-27',
    source: GOOGLE_PAGE,
    changes: [{ from: '2026-12-01', input: 4.0, output: 20.0, cacheRead: 0.2 }],
  },
  /* Google lists Carbon at $2 / $10 / $0.10 through 30 Nov, then $4 / $20 /
     $0.20 from 1 Dec. Cache writes remain uncharged until Google's announced
     12 Jan 2027 change; the shared fields represent implicit cache reads. */
  'gemini-4-carbon': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    asOf: '2026-11-27',
    source: GOOGLE_PAGE,
    changes: [{ from: '2026-12-01', input: 4.0, output: 20.0, cacheRead: 0.2 }],
  },
  /* $0.75 / $0.075 / $3.75 through 31 Dec 2026, then $1.50 / $0.15 / $7.50. */
  'gemini-3.8-flash': {
    input: 0.75,
    output: 3.75,
    cacheRead: 0.075,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-27',
    source: GOOGLE_PAGE,
    changes: [{ from: '2027-01-01', input: 1.5, output: 7.5, cacheRead: 0.15 }],
  },

  /* ------------------------------------------------------ Left unpriced --
     gemini-4-hydrogen-tiered-*  Google publishes Standard, Flex and Priority rates, but no
                          mapping from this tiered alias to one service tier. Keep it unknown.
                          https://aistudio.google.com/docs/pricing, read 2026-12-11.
     codex-auto-review    Auto-review safety checks have no public per-token rate. OpenAI says
                          they are free on ChatGPT plans, which is not a token price:
                          https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan
     glm-5.3              No vendor-published per-token rate is available. */
}

export const CACHE_READ_MULTIPLE = 0.1
export const CACHE_WRITE_5M_MULTIPLE = 1.25
export const CACHE_WRITE_1H_MULTIPLE = 2.0

/** A model id may carry a date suffix the table does not list. */
const DATED = /-\d{8}$/

/** Antigravity names a Gemini model with the effort it ran at. */
const GEMINI_EFFORT = /^(gemini-.+)-(?:minimal|low|medium|high|xhigh)$/

/** Strip a trailing `-YYYYMMDD` date suffix and any Gemini effort suffix (`-high`, etc.). */
export function stripModelSuffixes(model: string): string {
  const undated = model.replace(DATED, '')
  return GEMINI_EFFORT.exec(undated)?.[1] ?? undated
}

/** `null` when the model is not in the table, which is a finding rather than a zero. */
export function rateFor(model: string): ModelRate | null {
  return PRICES[model] ?? PRICES[stripModelSuffixes(model)] ?? null
}

/**
 * Tokens in the five columns the provider bills at different rates, for one API
 * call or summed over many. Cache reads and cache writes are separate fields
 * from input for exactly the reason the second warning gives. A type that
 * folded them together could not express the bug. The two cache writes stay
 * apart too: Claude's `cache_creation_input_tokens` is their sum, and a log that
 * kept only the sum could not be repriced.
 *
 * Codex's `input_tokens` includes its cached tokens. Subtract them before they
 * arrive here; that is an adapter's job.
 *
 * This was `Usage` here and `TokenSums` in Orrery's `calibrate.ts`, with the
 * same five fields. It is one type now, under the data model's name, and `calibrate.ts` imports it from here.
 */
export interface TokenSums {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWrite5mTokens: number
  readonly cacheWrite1hTokens: number
  /** Write tokens whose provider retention window is not present in the log. */
  readonly cacheWriteUnknownTokens?: number
}

export const NO_USAGE: TokenSums = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
}

export const plusUsage = (a: TokenSums, b: TokenSums): TokenSums => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
  cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
  ...((a.cacheWriteUnknownTokens ?? 0) + (b.cacheWriteUnknownTokens ?? 0) > 0
    ? { cacheWriteUnknownTokens: (a.cacheWriteUnknownTokens ?? 0) + (b.cacheWriteUnknownTokens ?? 0) }
    : {}),
})

/**
 * What one model's tokens cost. `unpriced` carries the id so the reason can
 * name it. A caller has to be able to say which model it could not price.
 */
export type Priced =
  | { readonly kind: 'priced'; readonly dollars: Dollars }
  | { readonly kind: 'unpriced'; readonly model: string }

/** Writes of unknown retention cannot be priced, unless the row charges nothing for either window. */
const windowMatters = (rate: ModelRate, usage: TokenSums): boolean =>
  (usage.cacheWriteUnknownTokens ?? 0) > 0 && !(rate.cacheWrite5m === 0 && rate.cacheWrite1h === 0)

export function priceUsage(model: string, usage: TokenSums): Priced {
  const rate = rateFor(model)
  if (rate === null || (rate.changes?.length ?? 0) > 0 || windowMatters(rate, usage)) return { kind: 'unpriced', model }
  return priceAtRate(rate, usage)
}

/** The instant a change takes effect: 00:00 UTC on its date. */
const takesEffect = (change: RateChange): number => Date.parse(`${change.from}T00:00:00Z`)

/** The row with every change in force at `at` applied. */
export function rateAt(rate: ModelRate, at: Instant): ModelRate {
  let current = rate
  for (const change of rate.changes ?? []) {
    if (at < takesEffect(change)) break
    current = { ...current, ...change }
  }
  return current
}

/** What one model's tokens cost at the time of the call, for a rate that may change. */
export function priceUsageAt(model: string, usage: TokenSums, at: Instant): Priced {
  const rate = rateFor(model)
  if (rate === null || windowMatters(rate, usage)) return { kind: 'unpriced', model }
  return priceAtRate(rateAt(rate, at), usage)
}

function priceAtRate(rate: ModelRate, usage: TokenSums): Priced {
  /** Kept as the same product, in the same order, so an unchanged row prices identically. */
  const cacheRead =
    rate.cacheRead === undefined
      ? usage.cacheReadTokens * rate.input * CACHE_READ_MULTIPLE
      : usage.cacheReadTokens * rate.cacheRead

  const cacheWrite5m =
    rate.cacheWrite5m === undefined
      ? usage.cacheWrite5mTokens * rate.input * CACHE_WRITE_5M_MULTIPLE
      : usage.cacheWrite5mTokens * rate.cacheWrite5m

  const cacheWrite1h =
    rate.cacheWrite1h === undefined
      ? usage.cacheWrite1hTokens * rate.input * CACHE_WRITE_1H_MULTIPLE
      : usage.cacheWrite1hTokens * rate.cacheWrite1h

  const microDollars =
    usage.inputTokens * rate.input +
    cacheRead +
    cacheWrite5m +
    cacheWrite1h +
    usage.outputTokens * rate.output

  return { kind: 'priced', dollars: dollars(microDollars / 1_000_000) }
}
