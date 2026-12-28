import { costEstimateOf, dollars, NO_USAGE } from 'agent-logs'
import type { CostEstimate } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import { costLine, costText, dollarsText, tokensExact, tokensShort, tokensText } from '../src/lib/usage-format'

const V = 'test-prices'
const priced = (d: number): CostEstimate => ({ kind: 'priced', dollars: dollars(d), priceTableVersion: V })

describe('the Est. $ and token formatter', () => {
  it('reads a priced cost as Est. $, with cents', () => {
    expect(costLine(priced(3.2))).toBe('Est. $3.20')
    expect(costLine(priced(1284.6))).toBe('Est. $1,284.60')
    expect(costLine(priced(0.078))).toBe('Est. $0.078')
    expect(costText(priced(3.2))).toEqual({ kind: 'priced', lead: 'Est. $3.20', note: null, value: '$3.20' })
  })

  it('reads a mix of priced and unpriced as $X+ (N unpriced)', () => {
    const mixed: CostEstimate = { kind: 'unpriced', priceTableVersion: V, unpricedModels: ['a', 'b'], why: 'no rate', partialDollars: dollars(41.2), pricedRunCount: 9, totalRunCount: 12 }
    expect(costLine(mixed)).toBe('Est. $41.20+ (3 unpriced)')
    expect(costText(mixed)).toMatchObject({ kind: 'partial', lead: 'Est. $41.20+', note: '3 unpriced', value: '$41.20+' })
    // Without counts, the unpriced models are what is left out.
    const run: CostEstimate = { kind: 'unpriced', priceTableVersion: V, unpricedModels: ['a', 'b'], why: 'no rate', partialDollars: dollars(1.5) }
    expect(costLine(run)).toBe('Est. $1.50+ (2 unpriced)')
  })

  it('reads no price as Est. —, never $0', () => {
    const none: CostEstimate = { kind: 'unpriced', priceTableVersion: V, unpricedModels: ['a'], why: 'no rate' }
    const unmeasured: CostEstimate = { kind: 'unmeasured', priceTableVersion: V, why: 'no usage' }
    expect(costText(none).lead).toBe('Est. —')
    expect(costLine(none)).toBe('Est. — (no rate)')
    expect(costLine(unmeasured)).toBe('Est. — (unmeasured)')
    // A stat cell's value says Est. —, not a bare dash, which is Loading.
    expect(costText(unmeasured)).toEqual({ kind: 'none', lead: 'Est. —', note: 'unmeasured', value: 'Est. —' })
    for (const c of [none, unmeasured]) expect(costLine(c)).not.toContain('$0')
  })

  it('explains why automated review has no public token price', () => {
    const estimate = costEstimateOf([{ model: 'codex-auto-review', tokens: { ...NO_USAGE, inputTokens: 100 } }])
    expect(costLine(estimate)).toBe('Est. — (codex-auto-review has no public per-token rate for automated safety checks)')
  })

  it('shortens tokens: 4.1M tok, 840K tok, and never 10.0K, 1000K or 1000.0M', () => {
    expect(tokensText(4_100_000)).toBe('4.1M tok')
    expect(tokensText(840_000)).toBe('840K tok')
    expect(tokensText(412_600_000)).toBe('412.6M tok')
    expect(tokensShort(1_234_000_000)).toBe('1.2B')
    expect(tokensShort(12_400)).toBe('12K')
    expect(tokensShort(512)).toBe('512')
    expect(tokensShort(0)).toBe('0')
    const cases: [number, string][] = [
      [9_500, '9.5K'],
      [9_949, '9.9K'],
      [9_950, '10K'],
      [9_999, '10K'],
      [999_499, '999K'],
      [999_500, '1.0M'],
      [999_949, '1.0M'],
      [999_999, '1.0M'],
      [999_949_999, '999.9M'],
      [999_950_000, '1.0B'],
      [999_999_999, '1.0B'],
    ]
    for (const [n, want] of cases) expect(tokensShort(n), String(n)).toBe(want)
  })

  it('writes every token for a tooltip: 540,128,903 tok', () => {
    expect(tokensExact(540_128_903)).toBe('540,128,903 tok')
    expect(tokensExact(Number.NaN)).toBe('—')
    expect(tokensExact(0)).toBe('0 tok')
  })

  it('writes dollars as $0.00, three decimals under a dime, cents above', () => {
    expect(dollarsText(0)).toBe('$0.00')
    expect(dollarsText(0.0004)).toBe('<$0.001')
    expect(dollarsText(0.078)).toBe('$0.078')
    expect(dollarsText(0.0995)).toBe('$0.10')
    expect(dollarsText(0.1)).toBe('$0.10')
    expect(dollarsText(1284.6)).toBe('$1,284.60')
  })
})
