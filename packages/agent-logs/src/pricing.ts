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
 * **Cache writes use the provider's windows.** In OpenAI rows the two write
 * columns represent 30 minutes and 12 hours where both rates are listed.
 * When a log omits the window and the rates differ, the call is unpriced.
 *
 * **Recorded usage only.** Claude fast rates and web-search fees apply when
 * the usage record gives speed or the billed search count. Tool names alone
 * do not give a search count. Antigravity records cache reads and supplies no
 * write count, including after Google's Gemini 4 write charge takes effect.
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
export const PRICES_VERSION = '2026-12-28'

interface TokenRates {
  readonly input: number
  readonly output: number
  /** Overrides Claude's default read multiplier. */
  readonly cacheRead?: number
  /** Short and long retention rates. Absent, Claude's multipliers apply. */
  readonly cacheWrite5m?: number
  readonly cacheWrite1h?: number
}

export interface ModelRate extends TokenRates {
  /** Requests above this length use these rates for the entire call. */
  readonly longPrompt?: TokenRates & { readonly over: number }
  /** Premium for a Claude call that explicitly recorded fast speed. */
  readonly fastMultiplier?: number
  /** ISO date the rate was read from its source. */
  readonly asOf: string
  /** Where the rate came from, short enough for a tooltip. */
  readonly source: string
  /**
   * Published rate changes, in date order. Each takes effect at 00:00
   * UTC on its `from` date (the provider names a day, not a zone), and replaces
   * the rates it states.
   */
  readonly changes?: readonly RateChange[]
}

/** The rates a model moves to on a date. Unstated columns keep their earlier value. */
export interface RateChange extends Partial<TokenRates> {
  /** ISO date the change takes effect, at 00:00 UTC. */
  readonly from: string
}

/** Rows with no cache-write charge state zero rather than inheriting Claude's multiples. */
const NO_CACHE_WRITE = { cacheWrite5m: 0, cacheWrite1h: 0 } as const

const ANTHROPIC_PAGE = 'https://platform.claude.com/docs/en/about-claude/pricing'
const HELM_CORE = 'helm-core pricing.ts (6d8a2d7, 2026-08-23)'
const WICKMERE_TABLE =
  'wickmere model-orchestration-and-usage.md table, read 2026-09-14; wickmere_cost.py MODEL_RATES'
const GOOGLE_PAGE = 'https://aistudio.google.com/docs/pricing (Standard tier)'
const OPENAI_PAGE = 'https://developers.openai.com/api/docs/pricing (Standard tier)'

function openAiRate(input: number, output: number, cacheRead: number, shortWrite: number, longWrite = shortWrite): TokenRates & Pick<ModelRate, 'longPrompt'> {
  return {
    input, output, cacheRead, cacheWrite5m: shortWrite, cacheWrite1h: longWrite,
    longPrompt: {
      over: 272_000,
      input: input * 2,
      output: output * 1.5,
      cacheRead: cacheRead * 2,
      cacheWrite5m: shortWrite * 2,
      cacheWrite1h: longWrite * 2,
    },
  }
}

const geminiWritesFromJanuary = (input: number): RateChange => ({
  from: '2027-01-12', cacheWrite5m: input * 1.25, cacheWrite1h: input * 1.25,
})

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
    fastMultiplier: 2,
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
  'claude-opus-5-6': {
    // Fast uses the published Anthropic-managed rate.
    input: 4, output: 20, cacheRead: 0.2, fastMultiplier: 2,
    asOf: PRICES_VERSION, source: ANTHROPIC_PAGE,
  },
  'claude-sonnet-5-6': {
    input: 2, output: 10, cacheRead: 0.1,
    asOf: PRICES_VERSION, source: ANTHROPIC_PAGE,
  },
  'claude-opus-5-5': {
    fastMultiplier: 2,
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    asOf: '2026-09-22',
    source: `${ANTHROPIC_PAGE}, read 2026-09-22; helm-core 080079f; wickmere_cost.py`,
  },
  'claude-opus-5': { input: 5.0, output: 25.0, fastMultiplier: 2, asOf: '2026-09-14', source: WICKMERE_TABLE },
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
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    longPrompt: { over: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 },
    asOf: PRICES_VERSION,
    source: ANTHROPIC_PAGE,
  },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, asOf: '2026-09-14', source: WICKMERE_TABLE },

  /* ------------------------------------------------------ OpenAI / Codex -- */
  'gpt-6.3-astra': {
    ...openAiRate(8, 40, 0.4, 10, 20),
    asOf: PRICES_VERSION,
    source: OPENAI_PAGE,
  },
  'gpt-6.2-astra': {
    ...openAiRate(8, 40, 0.4, 10, 20),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-6.2-astra',
  },
  'gpt-6.2-sol': {
    ...openAiRate(2, 10, 0.1, 2.5, 5),
    asOf: PRICES_VERSION,
    source: OPENAI_PAGE,
  },
  'gpt-6.1-terra': {
    ...openAiRate(1, 5, 0.05, 1.25, 2.5),
    asOf: PRICES_VERSION,
    source: OPENAI_PAGE,
  },
  'gpt-6-luna': {
    ...openAiRate(0.1, 0.5, 0.01, 0.125, 0.25),
    asOf: PRICES_VERSION,
    source: OPENAI_PAGE,
  },
  'gpt-6.1-sol': {
    ...openAiRate(2, 10, 0.1, 2.5),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-6.1-sol',
  },
  'gpt-6-sol': {
    ...openAiRate(2, 10, 0.2, 2.5),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-6-sol',
  },
  'gpt-6-astra': {
    ...openAiRate(10, 50, 1, 12.5),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-6-astra',
  },
  'gpt-5.6-sol': {
    ...openAiRate(5, 30, 0.5, 6.25, 12.5),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol',
  },
  'gpt-5.6-luna': {
    ...openAiRate(0.2, 1.2, 0.02, 0.25),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-5.6-luna',
  },
  'gpt-5.6-terra': {
    ...openAiRate(2, 12, 0.2, 2.5),
    asOf: PRICES_VERSION,
    source: 'https://developers.openai.com/api/docs/models/gpt-5.6-terra',
  },

  /* ------------------------------------------------------------- Google -- */
  'gemini-helium': {
    input: 1.5, output: 7.5, cacheRead: 0.075, ...NO_CACHE_WRITE,
    asOf: PRICES_VERSION, source: GOOGLE_PAGE,
  },
  'gemini-4-hydrogen': {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    ...NO_CACHE_WRITE,
    asOf: PRICES_VERSION,
    source: GOOGLE_PAGE,
    changes: [geminiWritesFromJanuary(1.5)],
  },
  'gemini-4-neon': {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.15,
    ...NO_CACHE_WRITE,
    asOf: PRICES_VERSION,
    source: GOOGLE_PAGE,
    changes: [geminiWritesFromJanuary(3)],
  },
  /* $2 / $0.10 / $10 through 30 Nov 2026, then $4 / $0.20 / $20. */
  'gemini-4-argon': {
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    ...NO_CACHE_WRITE,
    asOf: '2026-11-27',
    source: GOOGLE_PAGE,
    changes: [{ from: '2026-12-01', input: 4.0, output: 20.0, cacheRead: 0.2 }, geminiWritesFromJanuary(4)],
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
    asOf: PRICES_VERSION,
    source: GOOGLE_PAGE,
    changes: [{ from: '2026-12-01', input: 4.0, output: 20.0, cacheRead: 0.2 }, geminiWritesFromJanuary(4)],
  },
  /* $0.75 / $0.075 / $3.75 through 31 Dec 2026, then $1.50 / $0.15 / $7.50. */
  'gemini-3.8-flash': {
    input: 0.75,
    output: 3.75,
    cacheRead: 0.075,
    ...NO_CACHE_WRITE,
    asOf: PRICES_VERSION,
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
  /** Explicit speed on a Claude API call. Token totals do not carry a speed. */
  readonly fast?: true
  /** Billed Claude searches explicitly counted by the usage record. */
  readonly webSearchRequests?: number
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
export const COST_KINDS = ['input', 'cacheRead', 'cacheWrite', 'output', 'webSearch'] as const
export type CostKind = (typeof COST_KINDS)[number]

export type Priced =
  | { readonly kind: 'priced'; readonly dollars: Dollars }
  | { readonly kind: 'unpriced'; readonly model: string }

type PricedUsage =
  | (Extract<Priced, { kind: 'priced' }> & { readonly byKind: Readonly<Record<CostKind, number>> })
  | Extract<Priced, { kind: 'unpriced' }>

/** Total prompt length for one call, including tokens read from or written to caches. */
export const promptTokensOf = (usage: TokenSums): number =>
  usage.inputTokens + usage.cacheReadTokens + usage.cacheWrite5mTokens +
  usage.cacheWrite1hTokens + (usage.cacheWriteUnknownTokens ?? 0)

function estimateOnly(price: PricedUsage): Priced {
  return price.kind === 'priced' ? { kind: 'priced', dollars: price.dollars } : price
}

export function priceUsage(model: string, usage: TokenSums, promptTokens = promptTokensOf(usage)): Priced {
  return estimateOnly(priceUsageParts(model, usage, promptTokens))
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
export function priceUsageAt(model: string, usage: TokenSums, at: Instant, promptTokens = promptTokensOf(usage)): Priced {
  return estimateOnly(priceUsageParts(model, usage, promptTokens, at))
}

/** A single rate lookup produces both the estimate and the amounts that make it up. */
export function priceUsageParts(model: string, usage: TokenSums, promptTokens = promptTokensOf(usage), at?: Instant): PricedUsage {
  const rate = rateFor(model)
  if (rate === null || (at === undefined && (rate.changes?.length ?? 0) > 0)) return { kind: 'unpriced', model }
  return priceAtRate(model, at === undefined ? rate : rateAt(rate, at), usage, promptTokens)
}

function priceAtRate(model: string, modelRate: ModelRate, usage: TokenSums, promptTokens: number): PricedUsage {
  const rate = modelRate.longPrompt !== undefined && promptTokens > modelRate.longPrompt.over
    ? modelRate.longPrompt
    : modelRate
  const shortWrite = rate.cacheWrite5m ?? rate.input * CACHE_WRITE_5M_MULTIPLE
  const longWrite = rate.cacheWrite1h ?? rate.input * CACHE_WRITE_1H_MULTIPLE
  const unknownWrites = usage.cacheWriteUnknownTokens ?? 0
  const speed = usage.fast === true ? modelRate.fastMultiplier : 1
  if (speed === undefined || (unknownWrites > 0 && shortWrite !== longWrite)) return { kind: 'unpriced', model }

  const cacheRead = rate.cacheRead === undefined
    ? usage.cacheReadTokens * rate.input * CACHE_READ_MULTIPLE
    : usage.cacheReadTokens * rate.cacheRead
  const cacheWrite5m = rate.cacheWrite5m === undefined
    ? usage.cacheWrite5mTokens * rate.input * CACHE_WRITE_5M_MULTIPLE
    : usage.cacheWrite5mTokens * shortWrite
  const cacheWrite1h = rate.cacheWrite1h === undefined
    ? usage.cacheWrite1hTokens * rate.input * CACHE_WRITE_1H_MULTIPLE
    : usage.cacheWrite1hTokens * longWrite

  const input = usage.inputTokens * rate.input
  const output = usage.outputTokens * rate.output
  const cacheWriteUnknown = unknownWrites * shortWrite
  const microDollars = input + cacheRead + cacheWrite5m + cacheWrite1h + output + cacheWriteUnknown
  const usd = (amount: number): number => amount * speed / 1_000_000
  const webSearch = (usage.webSearchRequests ?? 0) * 0.01
  return {
    kind: 'priced',
    dollars: dollars(usd(microDollars) + webSearch),
    byKind: {
      input: usd(input),
      cacheRead: usd(cacheRead),
      cacheWrite: usd(cacheWrite5m + cacheWrite1h + cacheWriteUnknown),
      output: usd(output),
      webSearch,
    },
  }
}
