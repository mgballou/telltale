// The one formatter for Est. $ and tokens, so `$X+ (N unpriced)` reads the
// same on the rail, the run tooltip, the record header and the stats strip.
//
// Rules:
// - Est. $ leads, and a run with no price reads `Est. —`, never `$0`.
// - A mix of priced and unpriced reads `Est. $X+ (N unpriced)`, N being `totalRunCount -
//   pricedRunCount`.
// - Zero reads `$0.00`.
// - Tokens read `4.1M tok`, `840K tok`.

import type { CostEstimate } from 'agent-logs'

const US = 'en-US'

/** `$0.00`, `<$0.001`, `$0.078` under a dime, `$3.20`, `$1,284.60`. */
export function dollarsText(dollars: number): string {
  // Three decimals only for a cost above zero that still rounds below a dime.
  const thousandths = Math.round(dollars * 1000)
  if (dollars > 0 && thousandths === 0) return '<$0.001'
  if (dollars > 0 && thousandths < 100) return `$${(thousandths / 1000).toFixed(3)}`
  return `$${dollars.toLocaleString(US, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** How a cost reads: the lead (`Est. $3.20`, `Est. $41.20+`, `Est. —`) and a muted note. */
export interface CostText {
  readonly kind: 'priced' | 'partial' | 'none'
  readonly lead: string
  /** `3 unpriced` beside a partial sum; a reason or `unmeasured` beside `est. —`; else null. */
  readonly note: string | null
  /** A stat cell's value: `$3.20`, `$41.20+`, or `Est. —` with no price (a bare `—` is Loading). */
  readonly value: string
}

/** How many runs (or sessions) a partial sum leaves out. */
function unpricedCount(cost: Extract<CostEstimate, { kind: 'unpriced' }>): number {
  if (cost.totalRunCount !== undefined && cost.pricedRunCount !== undefined) return cost.totalRunCount - cost.pricedRunCount
  return cost.unpricedModels.length
}

export function costText(cost: CostEstimate): CostText {
  if (cost.kind === 'priced') {
    const value = dollarsText(cost.dollars)
    return { kind: 'priced', lead: `Est. ${value}`, note: null, value }
  }
  if (cost.kind === 'unpriced' && cost.partialDollars !== undefined) {
    const value = `${dollarsText(cost.partialDollars)}+`
    return { kind: 'partial', lead: `Est. ${value}`, note: `${String(unpricedCount(cost))} unpriced`, value }
  }
  return { kind: 'none', lead: 'Est. —', note: cost.kind === 'unpriced' ? cost.why : cost.kind, value: 'Est. —' }
}

/** One line, as the run tooltip writes it: `Est. $3.20`, `Est. $41.20+ (3 unpriced)`, `Est. — (unmeasured)`. */
export function costLine(cost: CostEstimate): string {
  const t = costText(cost)
  return t.note === null ? t.lead : `${t.lead} (${t.note})`
}

/** `4.1M`, `412.6M`, `1.2B`, `840K`, `9.5K`, `512`: no unit. */
export function tokensShort(tokens: number): string {
  const n = Math.max(0, tokens)
  // Each cut sits where the smaller unit would round up to 1,000 of itself.
  if (n >= 999_950_000) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 999_500) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 9_950) return `${String(Math.round(n / 1e3))}K`
  if (n >= 1_000) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

/** `4.1M tok`. */
export const tokensText = (tokens: number): string => `${tokensShort(tokens)} tok`

/** In place of a token figure the log does not give, which is not zero. */
export const TOKENS_UNMEASURED = 'tokens unmeasured'

/** Every token, for a tooltip under a short figure: `4,123,456 tok`. A non-finite count reads `—`. */
export const tokensExact = (tokens: number): string =>
  Number.isFinite(tokens) ? `${Math.round(Math.max(0, tokens)).toLocaleString(US)} tok` : '—'
