/**
 * Token, cost, and plan-window measurement types.
 *
 * Unmeasured and unpriced states are explicit union variants, never zero.
 */

import type { TokenSums } from '../pricing.js'
import type { Dollars } from '../primitives.js'
import type { RunnerUsageReading } from '../usage.js'

/** Per-model call count across a session, run, or scan index entry. */
export interface ModelCount {
  readonly model: string
  readonly calls: number
}

/** Per-model deduplicated five-column token sums. */
export interface ModelTokens {
  readonly model: string
  readonly tokens: TokenSums
}

/**
 * Deduplicated five-column token usage, or an explicit reason when token
 * counts were missing from the log.
 */
export type UsageMeasurement =
  | { readonly kind: 'measured'; readonly tokens: TokenSums }
  | { readonly kind: 'unmeasured'; readonly why: string }

/**
 * Estimated USD derived from dated list prices.
 *
 * - `priced`: every billed model in scope has a row in `PRICES`.
 * - `unpriced`: at least one model has no row in `PRICES`; mixed rollups
 *   carry `partialDollars`, `pricedRunCount`, and `totalRunCount` so UI
 *   totals read `$X+ (N unpriced)`.
 * - `unmeasured`: token usage is absent from the underlying log.
 */
export type CostEstimate =
  | {
      readonly kind: 'priced'
      readonly dollars: Dollars
      readonly priceTableVersion: string
    }
  | {
      readonly kind: 'unpriced'
      readonly priceTableVersion: string
      readonly unpricedModels: readonly string[]
      readonly why: string
      readonly partialDollars?: Dollars
      readonly pricedRunCount?: number
      readonly totalRunCount?: number
    }
  | {
      readonly kind: 'unmeasured'
      readonly priceTableVersion: string
      readonly why: string
    }

/**
 * Source-level plan-window percentage reading. Specializes `RunnerUsageReading` with `unit: 'percent'`
 * plus `windowMinutes` and `live` rather than defining a second reading shape.
 */
export type PlanWindowReading = RunnerUsageReading & {
  readonly unit: 'percent'
  readonly windowMinutes: number | null
  readonly live: boolean
}
