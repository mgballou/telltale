import { dollars, PRICES_VERSION } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import { costCountsOf } from '../src/index-readout'
import type { CostEstimate } from 'agent-logs'

describe('costCountsOf', () => {
  it('reports unpriced sums without dollars or run counts', () => {
    const cost: CostEstimate = {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['made-up-model'],
      why: 'no published rate for made-up-model',
    }
    expect(costCountsOf(cost)).toEqual({
      cost: 'unpriced',
      costDollars: false,
      costPricedRuns: null,
      costTotalRuns: null,
    })
  })

  it('reports a partly priced sum with its dollars and run counts', () => {
    const cost: CostEstimate = {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['made-up-model'],
      why: 'no published rate for made-up-model',
      partialDollars: dollars(1.25),
      pricedRunCount: 3,
      totalRunCount: 5,
    }
    expect(costCountsOf(cost)).toEqual({
      cost: 'unpriced',
      costDollars: true,
      costPricedRuns: 3,
      costTotalRuns: 5,
    })
  })

  it('reports a fully priced sum with dollars and no unpriced run counts', () => {
    const cost: CostEstimate = { kind: 'priced', dollars: dollars(2.5), priceTableVersion: PRICES_VERSION }
    expect(costCountsOf(cost)).toEqual({
      cost: 'priced',
      costDollars: true,
      costPricedRuns: null,
      costTotalRuns: null,
    })
  })
})
