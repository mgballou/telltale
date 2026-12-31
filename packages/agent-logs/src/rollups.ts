/**
 * Cost rollup helpers.
 *
 * Unmeasured and unpriced estimates remain explicit union variants and are never
 * coerced to `$0`. In a rollup, an unmeasured part counts as unpriced, so known
 * spend still shows as `$X+ (N unpriced)`.
 */

import type { TokenSums } from './pricing.js'
import { PRICES_VERSION, priceUsage, priceUsageAt, rateFor, stripModelSuffixes } from './pricing.js'
import type { Instant } from './primitives.js'
import { dollars } from './primitives.js'
import type { CostEstimate } from './types/usage.js'

/** Per-model token slice passed to `costEstimateOf`. */
export interface ModelCostPart {
  readonly model: string
  readonly tokens: TokenSums
  /** When present, prices the slice at its call time via `priceUsageAt` (needed for rate-changing models). */
  readonly at?: Instant
  /** Individual prompt length when tokens sums several equivalent calls. */
  readonly promptTokens?: number
}

/**
 * Price per-model token slices into a `CostEstimate` stamped with `PRICES_VERSION`.
 *
 * Empty input yields `'unmeasured'` rather than `$0`. A mix of priced and
 * unpriced models carries `partialDollars`, `pricedRunCount: 0`, and
 * `totalRunCount: 1`: the one session (or run) priced here is not fully priced.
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
  const unpricedReasons = new Set<string>()

  for (const part of byModel) {
    const priced =
      part.at === undefined
        ? priceUsage(part.model, part.tokens, part.promptTokens)
        : priceUsageAt(part.model, part.tokens, part.at, part.promptTokens)
    if (priced.kind === 'priced') {
      pricedSum += priced.dollars
      hasPriced = true
    } else {
      unpricedSet.add(priced.model)
      unpricedReasons.add(unpricedWhy(priced.model, part.tokens, part.at))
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
  const why = rollupWhy(unpricedModels, unpricedReasons)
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

const NO_RATE = 'no published rate for '
const NO_RETENTION = 'cache-write retention window not recorded for '

/** Explain why a model's usage could not be priced. */
export function unpricedWhy(model: string, tokens: TokenSums, at?: Instant): string {
  const rate = rateFor(model)
  if (rate === null) return missingRateWhy(model)
  if (tokens.fast === true && rate.fastMultiplier === undefined) return `no published fast rate for ${model}`
  if (at === undefined && (rate.changes?.length ?? 0) > 0) return `call date not recorded for ${model}`
  return (tokens.cacheWriteUnknownTokens ?? 0) > 0
    ? `${NO_RETENTION}${model}`
    : `${NO_RATE}${model}`
}

function missingRateWhy(model: string): string {
  const id = stripModelSuffixes(model)
  if (id === 'codex-auto-review') return `${model} has no public per-token rate for automated safety checks`
  if (id === 'gemini-4-hydrogen-tiered') return `${model} does not identify a published Google service tier`
  return `${NO_RATE}${model}`
}

/** Repair the legacy reason on a stored estimate without changing its measured amounts. */
export function refreshStoredCostReason(estimate: CostEstimate): CostEstimate {
  if (estimate.kind !== 'unpriced') return estimate
  const reasons = estimate.why.split('; ')
  let changed = false
  for (const [index, reason] of reasons.entries()) {
    if (!reason.startsWith(NO_RETENTION)) continue
    const model = reason.slice(NO_RETENTION.length)
    if (!estimate.unpricedModels.includes(model) || rateFor(model) !== null) continue
    reasons[index] = missingRateWhy(model)
    changed = true
  }
  return changed ? { ...estimate, why: rollupWhy(estimate.unpricedModels, new Set(reasons)) } : estimate
}

/**
 * One `why` for a rollup that is not fully priced: the models with no published rate, then
 * every other distinct reason a part gave, such as a part with no token usage.
 */
function rollupWhy(models: readonly string[], whys: ReadonlySet<string>): string {
  const reasons = new Set<string>()
  const rateReasons = [...whys].flatMap((why) => why.split('; ')).filter((why) => why.startsWith(NO_RATE))
  const withoutRates = models.filter((model) => {
    const hasRateReason = rateReasons.some(
      (why) => why.slice(NO_RATE.length).split(', ').includes(model),
    )
    return hasRateReason
  })
  if (withoutRates.length > 0) reasons.add(`${NO_RATE}${withoutRates.join(', ')}`)
  for (const why of whys) {
    for (const reason of why.split('; ')) if (reason !== '' && !reason.startsWith(NO_RATE)) reasons.add(reason)
  }
  return reasons.size === 0 ? 'unpriced model' : [...reasons].join('; ')
}

/**
 * Roll up `CostEstimate` parts into one total.
 *
 * **Each part counts as one.** A part is one unit of the level being summed: a session when
 * a run sums its sessions, a run when the Index or a project sums its runs. N in
 * `$X+ (N unpriced)` is `totalRunCount - pricedRunCount`: the parts that are not fully
 * priced. A part's own `pricedRunCount` and `totalRunCount` are not carried up, so a run that
 * is itself a partial sum of its sessions counts as one run that is not priced. Sum leaves,
 * never totals of totals.
 *
 * - Empty input is `'unmeasured'`, never `$0`.
 * - Every part `'priced'`: `'priced'`, the dollars summed.
 * - Every part `'unmeasured'`: `'unmeasured'`.
 * - Otherwise `'unpriced'`. An `'unmeasured'` part counts toward the total as a part that is
 *   not priced, as an `'unpriced'` part does: unmeasured runs count as unpriced. When
 *   any part carries dollars (a `'priced'` part, or an `'unpriced'` part's `partialDollars`),
 *   the result carries `partialDollars`, `pricedRunCount` and `totalRunCount`. When none
 *   does, it carries none of the three, and reads `est. —`.
 * - `why` names the models with no published rate, then each other reason a part gave.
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
  const whys = new Set<string>()

  let sum = 0
  let hasDollars = false
  let pricedCount = 0
  let unmeasuredCount = 0

  for (const part of parts) {
    switch (part.kind) {
      case 'unmeasured':
        unmeasuredWhys.add(part.why)
        whys.add(part.why)
        unmeasuredCount += 1
        break
      case 'priced':
        sum += part.dollars
        hasDollars = true
        pricedCount += 1
        break
      case 'unpriced':
        for (const model of part.unpricedModels) unpricedModels.add(model)
        whys.add(part.why)
        if (part.partialDollars !== undefined) {
          sum += part.partialDollars
          hasDollars = true
        }
        break
    }
  }

  if (pricedCount === parts.length) {
    return {
      kind: 'priced',
      dollars: dollars(sum),
      priceTableVersion,
    }
  }

  if (unmeasuredCount === parts.length) {
    return {
      kind: 'unmeasured',
      priceTableVersion,
      why: [...new Set([...unmeasuredWhys].flatMap((why) => why.split('; ').filter((reason) => reason !== '')))].join('; '),
    }
  }

  const models = [...unpricedModels]
  const why = rollupWhy(models, whys)

  if (!hasDollars) {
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
    partialDollars: dollars(sum),
    pricedRunCount: pricedCount,
    totalRunCount: parts.length,
  }
}
