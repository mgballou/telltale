/**
 * Cost rollup helpers.
 *
 * Unmeasured and unpriced estimates remain explicit union variants and are never
 * coerced to `$0`.
 */

import type { TokenSums } from './pricing.js'
import { PRICES_VERSION, priceUsage, priceUsageAt } from './pricing.js'
import type { Instant } from './primitives.js'
import { dollars } from './primitives.js'
import type { CostEstimate } from './types/usage.js'

/** Per-model token slice passed to `costEstimateOf`. */
export interface ModelCostPart {
  readonly model: string
  readonly tokens: TokenSums
  /** When present, prices the slice at its call time via `priceUsageAt` (needed for rate-changing models). */
  readonly at?: Instant
}

/**
 * Price per-model token slices into a `CostEstimate` stamped with `PRICES_VERSION`.
 *
 * Empty input yields `'unmeasured'` rather than `$0`. A mix of priced and
 * unpriced models carries `partialDollars`, `pricedRunCount: 0`, and
 * `totalRunCount: 1`.
 */
export function costEstimateOf(byModel: readonly ModelCostPart[]): CostEstimate {
  if (byModel.length === 0) {
    return {
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why: 'no token usage to price',
    }
  }

  let pricedSum = 0
  let hasPriced = false
  const unpricedSet = new Set<string>()

  for (const part of byModel) {
    const priced =
      part.at === undefined
        ? priceUsage(part.model, part.tokens)
        : priceUsageAt(part.model, part.tokens, part.at)
    if (priced.kind === 'priced') {
      pricedSum += priced.dollars
      hasPriced = true
    } else {
      unpricedSet.add(priced.model)
    }
  }

  if (unpricedSet.size === 0) {
    return {
      kind: 'priced',
      dollars: dollars(pricedSum),
      priceTableVersion: PRICES_VERSION,
    }
  }

  const unpricedModels = [...unpricedSet]
  const why = `no published rate for ${unpricedModels.join(', ')}`
  if (!hasPriced) {
    return {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels,
      why,
    }
  }

  return {
    kind: 'unpriced',
    priceTableVersion: PRICES_VERSION,
    unpricedModels,
    why,
    partialDollars: dollars(pricedSum),
    pricedRunCount: 0,
    totalRunCount: 1,
  }
}

function resolveTableVersion(parts: readonly CostEstimate[]): string {
  const first = parts[0]
  if (first === undefined) return PRICES_VERSION
  for (const part of parts) {
    if (part.priceTableVersion !== first.priceTableVersion) return PRICES_VERSION
  }
  return first.priceTableVersion
}

/**
 * Roll up `CostEstimate` parts across sessions, runs, or calls.
 *
 * - Empty input or any `'unmeasured'` part stays `'unmeasured'`, never `$0`.
 * - All `'priced'` parts sum into `'priced'`.
 * - A mix of `'priced'` and `'unpriced'` parts returns `'unpriced'` with
 *   `partialDollars`, `pricedRunCount`, and `totalRunCount` (`$X+ (N unpriced)`).
 */
export function sumCostEstimates(parts: readonly CostEstimate[]): CostEstimate {
  if (parts.length === 0) {
    return {
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why: 'no cost estimates to sum',
    }
  }

  const priceTableVersion = resolveTableVersion(parts)
  const unmeasuredWhys = new Set<string>()
  const unpricedModels = new Set<string>()
  const unpricedWhys = new Set<string>()

  let partialSum = 0
  let hasPartial = false
  let pricedRunCount = 0
  let totalRunCount = 0

  for (const part of parts) {
    switch (part.kind) {
      case 'unmeasured':
        unmeasuredWhys.add(part.why)
        break
      case 'priced':
        partialSum += part.dollars
        hasPartial = true
        pricedRunCount += 1
        totalRunCount += 1
        break
      case 'unpriced':
        for (const model of part.unpricedModels) unpricedModels.add(model)
        unpricedWhys.add(part.why)
        if (part.partialDollars !== undefined) {
          partialSum += part.partialDollars
          hasPartial = true
        }
        pricedRunCount += part.pricedRunCount ?? 0
        totalRunCount += part.totalRunCount ?? 1
        break
    }
  }

  if (unmeasuredWhys.size > 0) {
    return {
      kind: 'unmeasured',
      priceTableVersion,
      why: [...unmeasuredWhys].join('; '),
    }
  }

  if (unpricedModels.size === 0 && unpricedWhys.size === 0) {
    return {
      kind: 'priced',
      dollars: dollars(partialSum),
      priceTableVersion,
    }
  }

  const models = [...unpricedModels]
  const why =
    unpricedWhys.size === 1 && models.length <= 1
      ? ([...unpricedWhys][0] ?? 'unpriced model')
      : `no published rate for ${models.join(', ')}`

  if (!hasPartial) {
    return {
      kind: 'unpriced',
      priceTableVersion,
      unpricedModels: models,
      why,
    }
  }

  return {
    kind: 'unpriced',
    priceTableVersion,
    unpricedModels: models,
    why,
    partialDollars: dollars(partialSum),
    pricedRunCount,
    totalRunCount,
  }
}
