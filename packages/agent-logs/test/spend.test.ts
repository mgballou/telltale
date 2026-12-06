import { describe, expect, it } from 'vitest'

import type { TokenSums } from '../src/pricing.js'
import { NO_USAGE, priceUsage } from '../src/pricing.js'
import { dollars, instant } from '../src/primitives.js'
import type { Spend } from '../src/spend.js'
import { NOTHING_MEASURED, isMeasured, measuredDollars } from '../src/spend.js'

/**
 * Lifted from `orrery/packages/deciding/test/calibrate.test.ts` (3490109)
 * on 27 November 2026. The `spend` cases are kept, with the tokens a transcript
 * spend now has to carry. Every `calibrateFrom` case stayed behind with
 * `calibrateFrom`. The rest are new.
 */

const AT = instant(0)

describe('spend', () => {
  it('reports a measured figure', () => {
    const s: Spend = {
      kind: 'measured',
      dollars: dollars(9.42),
      from: 'transcript',
      at: AT,
      tokens: NO_USAGE,
    }
    expect(measuredDollars(s)).toBe(9.42)
  })

  it('reports nothing rather than zero when it could not measure', () => {
    const s: Spend = { kind: 'unmeasured', why: 'the pane dropped the cost field' }
    expect(measuredDollars(s)).toBeNull()
  })

  it('narrows a measured spend', () => {
    const s: Spend = { kind: 'measured', dollars: dollars(1), from: 'pane', at: AT }
    expect(isMeasured(s)).toBe(true)
  })

  it('does not narrow an unmeasured one', () => {
    const s: Spend = { kind: 'unmeasured', why: 'no transcript' }
    expect(isMeasured(s)).toBe(false)
  })
})

describe('the default for a run nobody measured', () => {
  it('is unmeasured, with a reason, and is worth no dollars rather than zero', () => {
    expect(NOTHING_MEASURED.kind).toBe('unmeasured')
    expect(NOTHING_MEASURED.kind === 'unmeasured' && NOTHING_MEASURED.why.length > 0).toBe(true)
    expect(measuredDollars(NOTHING_MEASURED)).toBeNull()
  })
})

describe('a transcript spend and the tokens it was priced from', () => {
  /** The 23 August call that the transcript reader's header records. */
  const TOKENS: TokenSums = {
    ...NO_USAGE,
    inputTokens: 2,
    outputTokens: 4,
    cacheWrite1hTokens: 39_829,
  }

  it('carries the same tokens the price came from', () => {
    const priced = priceUsage('claude-opus-5', TOKENS)
    if (priced.kind !== 'priced') throw new Error('claude-opus-5 should be in the table')
    const s: Spend = {
      kind: 'measured',
      dollars: priced.dollars,
      from: 'transcript',
      at: AT,
      tokens: TOKENS,
    }
    expect(measuredDollars(s)).toBeCloseTo(0.3984, 10)
    expect(isMeasured(s) ? s.tokens : null).toEqual(TOKENS)
  })
})

describe('shapes the type refuses', () => {
  it('refuses a transcript spend with no tokens', () => {
    // @ts-expect-error A transcript spend must say what it was priced from.
    const s: Spend = { kind: 'measured', dollars: dollars(1), from: 'transcript', at: AT }
    expect(s.kind).toBe('measured')
  })

  it('refuses an unmeasured spend that carries dollars', () => {
    // @ts-expect-error Unmeasured has no figure, not a zero one.
    const s: Spend = { kind: 'unmeasured', why: 'none', dollars: dollars(0) }
    expect(s.kind).toBe('unmeasured')
  })

  it('refuses an unmeasured Claude spend from runnerSpend', () => {
    // @ts-expect-error Claude's status line prints dollars, so it is not a runner without them.
    const s: Spend = { kind: 'unmeasured', why: 'none', runner: 'claude_code' }
    expect(s.kind).toBe('unmeasured')
  })

  it('refuses the legacy runner-zero spend', () => {
    // @ts-expect-error Runs has no logs from before usage units.
    const s: Spend = { kind: 'measured', dollars: dollars(0), from: 'runner', runner: 'codex', at: AT }
    expect(s.kind).toBe('measured')
  })
})
