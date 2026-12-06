import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  costEstimateOf,
  dollars,
  instant,
  NO_USAGE,
  PRICES_VERSION,
  priceUsage,
  sumCostEstimates,
  type CostEstimate,
  type TokenSums,
} from '../src/index.js'

const MILLION = 1_000_000
const usage = (parts: Partial<TokenSums>): TokenSums => ({ ...NO_USAGE, ...parts })

const BEFORE_ARGON_CHANGE = instant(Date.parse('2026-11-30T23:59:59Z'))
const AFTER_ARGON_CHANGE = instant(Date.parse('2026-12-01T00:00:00Z'))

const anyDollars = fc.double({ min: 0, max: 10_000, noNaN: true, noDefaultInfinity: true })

const anyPricedEstimate = anyDollars.map(
  (amount): CostEstimate => ({
    kind: 'priced',
    dollars: dollars(amount),
    priceTableVersion: PRICES_VERSION,
  }),
)

const anyUnpricedEstimate = fc
  .array(fc.constantFrom('claude-fable-5-2', 'gpt-5.6-sol', 'codex-auto-review', 'unknown-m'), {
    minLength: 1,
    maxLength: 3,
  })
  .map((models): CostEstimate => {
    const unique = [...new Set(models)]
    return {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: unique,
      why: `no published rate for ${unique.join(', ')}`,
    }
  })

const anyUnmeasuredEstimate = fc
  .constantFrom('token usage missing in log', 'legacy log without usage')
  .map(
    (why): CostEstimate => ({
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why,
    }),
  )

describe('costEstimateOf', () => {
  it('returns unmeasured rather than $0 when given no model usage', () => {
    expect(costEstimateOf([])).toEqual({
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why: 'no token usage to price',
    })
  })

  it('prices multiple known models and stamps PRICES_VERSION', () => {
    const opusTokens = usage({ inputTokens: MILLION, outputTokens: MILLION })
    const lunaTokens = usage({ inputTokens: MILLION, cacheReadTokens: MILLION })
    const est = costEstimateOf([
      { model: 'claude-opus-5-5-20261001', tokens: opusTokens },
      { model: 'gpt-6-luna', tokens: lunaTokens },
    ])

    const expectedOpus = priceUsage('claude-opus-5-5-20261001', opusTokens)
    const expectedLuna = priceUsage('gpt-6-luna', lunaTokens)
    if (expectedOpus.kind !== 'priced' || expectedLuna.kind !== 'priced') {
      throw new Error('expected known models to price')
    }

    expect(est.kind).toBe('priced')
    if (est.kind === 'priced') {
      expect(est.priceTableVersion).toBe(PRICES_VERSION)
      expect(est.dollars).toBeCloseTo(expectedOpus.dollars + expectedLuna.dollars, 10)
    }
  })

  it('prices rate-changing models at their call time when `at` is supplied, and marks them unpriced without `at`', () => {
    const tokens = usage({ inputTokens: MILLION })
    expect(costEstimateOf([{ model: 'gemini-4-argon-high', tokens }])).toEqual({
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['gemini-4-argon-high'],
      why: 'no published rate for gemini-4-argon-high',
    })

    const before = costEstimateOf([
      { model: 'gemini-4-argon-high', tokens, at: BEFORE_ARGON_CHANGE },
    ])
    expect(before).toEqual({
      kind: 'priced',
      dollars: dollars(2),
      priceTableVersion: PRICES_VERSION,
    })

    const after = costEstimateOf([
      { model: 'gemini-4-argon-high', tokens, at: AFTER_ARGON_CHANGE },
    ])
    expect(after).toEqual({
      kind: 'priced',
      dollars: dollars(4),
      priceTableVersion: PRICES_VERSION,
    })

    const spanning = costEstimateOf([
      { model: 'gemini-4-argon-high', tokens, at: BEFORE_ARGON_CHANGE },
      { model: 'gemini-4-argon-high', tokens, at: AFTER_ARGON_CHANGE },
    ])
    expect(spanning).toEqual({
      kind: 'priced',
      dollars: dollars(6),
      priceTableVersion: PRICES_VERSION,
    })
  })

  it('keeps partialDollars when mixing priced and unpriced models', () => {
    const est = costEstimateOf([
      { model: 'claude-sonnet-5-5', tokens: usage({ inputTokens: MILLION }) },
      { model: 'claude-fable-5-2', tokens: usage({ inputTokens: MILLION }) },
      { model: 'claude-fable-5-2', tokens: usage({ outputTokens: MILLION }) },
    ])
    expect(est).toEqual({
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['claude-fable-5-2'],
      why: 'no published rate for claude-fable-5-2',
      partialDollars: dollars(2),
      pricedRunCount: 0,
      totalRunCount: 1,
    })
  })
})

describe('sumCostEstimates', () => {
  it('returns unmeasured rather than $0 on empty input', () => {
    expect(sumCostEstimates([])).toEqual({
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why: 'no cost estimates to sum',
    })
  })

  it('sums a mix of priced and unpriced parts into partialDollars with exact counts', () => {
    const pricedA: CostEstimate = {
      kind: 'priced',
      dollars: dollars(1.5),
      priceTableVersion: PRICES_VERSION,
    }
    const pricedB: CostEstimate = {
      kind: 'priced',
      dollars: dollars(2.25),
      priceTableVersion: PRICES_VERSION,
    }
    const unpriced: CostEstimate = {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['codex-auto-review'],
      why: 'no published rate for codex-auto-review',
    }

    const total = sumCostEstimates([pricedA, unpriced, pricedB])
    expect(total).toEqual({
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['codex-auto-review'],
      why: 'no published rate for codex-auto-review',
      partialDollars: dollars(3.75),
      pricedRunCount: 2,
      totalRunCount: 3,
    })
  })

  it('keeps unmeasured as unmeasured when mixed with priced or unpriced parts, never $0', () => {
    const priced: CostEstimate = {
      kind: 'priced',
      dollars: dollars(5),
      priceTableVersion: PRICES_VERSION,
    }
    const unpriced: CostEstimate = {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['unknown-x'],
      why: 'no published rate for unknown-x',
    }
    const unmeasured: CostEstimate = {
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why: 'token usage missing in log',
    }

    expect(sumCostEstimates([priced, unmeasured])).toEqual(unmeasured)
    expect(sumCostEstimates([unpriced, unmeasured])).toEqual(unmeasured)
  })

  it('property: priced cost rollups add regardless of ordering', () => {
    fc.assert(
      fc.property(fc.array(anyPricedEstimate, { minLength: 1, maxLength: 20 }), (parts) => {
        const expected = parts.reduce(
          (sum, part) => sum + (part.kind === 'priced' ? part.dollars : 0),
          0,
        )
        const forward = sumCostEstimates(parts)
        const reversed = sumCostEstimates([...parts].reverse())

        expect(forward.kind).toBe('priced')
        expect(reversed.kind).toBe('priced')
        if (forward.kind === 'priced' && reversed.kind === 'priced') {
          expect(forward.dollars).toBeCloseTo(expected, 8)
          expect(reversed.dollars).toBeCloseTo(expected, 8)
        }
      }),
    )
  })

  it('property: mixed priced and unpriced rollups accumulate partialDollars and run counts', () => {
    fc.assert(
      fc.property(
        fc.array(anyPricedEstimate, { minLength: 1, maxLength: 10 }),
        fc.array(anyUnpricedEstimate, { minLength: 1, maxLength: 10 }),
        (pricedParts, unpricedParts) => {
          const total = sumCostEstimates([...pricedParts, ...unpricedParts])
          const expectedPartial = pricedParts.reduce(
            (sum, p) => sum + (p.kind === 'priced' ? p.dollars : 0),
            0,
          )
          const expectedModels = new Set(
            unpricedParts.flatMap((u) => (u.kind === 'unpriced' ? u.unpricedModels : [])),
          )

          expect(total.kind).toBe('unpriced')
          if (total.kind === 'unpriced') {
            expect(total.partialDollars).toBeCloseTo(expectedPartial, 8)
            expect(total.pricedRunCount).toBe(pricedParts.length)
            expect(total.totalRunCount).toBe(pricedParts.length + unpricedParts.length)
            expect(new Set(total.unpricedModels)).toEqual(expectedModels)
          }
        },
      ),
    )
  })

  it('property: unmeasured stays unmeasured across any combination and never becomes $0', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(anyPricedEstimate, anyUnpricedEstimate, anyUnmeasuredEstimate), {
          maxLength: 10,
        }),
        anyUnmeasuredEstimate,
        (otherParts, unmeasured) => {
          const total = sumCostEstimates([...otherParts, unmeasured])
          expect(total.kind).toBe('unmeasured')
          expect('dollars' in total).toBe(false)
          expect('partialDollars' in total).toBe(false)
        },
      ),
    )
  })
})
