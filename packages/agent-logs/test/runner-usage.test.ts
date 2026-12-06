import { describe, expect, it } from 'vitest'

import type { Dollars } from '../src/primitives.js'
import { instant, sourceId } from '../src/primitives.js'
import { measuredDollars, runnerSpend } from '../src/spend.js'
import type { RunnerUsageReading } from '../src/usage.js'
import { RUNNER_KINDS } from '../src/runner.js'
import { USAGE_UNITS } from '../src/usage.js'

/**
 * Lifted from `orrery/packages/deciding/test/runner-usage.test.ts`
 * (3490109) on 27 November 2026. The Codex `runnerSpend` case is kept, with
 * the reason Runs gives. The pi and Copilot cases stayed behind with those
 * runners, and Antigravity's is restored from helm-core's runner list.
 * The four ledger cases stayed behind with `UsageLedger` and Orrery's
 * event reducer. The reading cases are new.
 */

const AT = instant(1_789_000_000_000)
const SOURCE = sourceId('dana-mbp-codex')

const codexWindow: RunnerUsageReading = {
  sourceId: SOURCE,
  runner: 'codex',
  unit: 'percent',
  window: '5h',
  used: 43,
  remaining: 57,
  resetAt: instant(1_789_018_000_000),
  readAt: AT,
  source: 'session JSONL rate_limits',
  unavailableReason: null,
}

const agyWindow: RunnerUsageReading = {
  sourceId: sourceId('dana-mbp-agy'),
  runner: 'agy',
  unit: 'percent',
  window: '5h',
  used: null,
  remaining: null,
  resetAt: null,
  readAt: AT,
  source: 'transcript_full.jsonl',
  unavailableReason: 'no_rate_limits_in_logs',
}

describe('the runners and units', () => {
  it('names Claude, Codex and Antigravity', () => {
    expect(RUNNER_KINDS).toEqual(['claude_code', 'codex', 'agy'])
  })

  it('names dollars, tokens and percent', () => {
    expect(USAGE_UNITS).toEqual(['dollars', 'tokens', 'percent'])
  })
})

describe('runner spend', () => {
  it('does not turn Codex window percentage into dollars', () => {
    expect(runnerSpend('codex')).toEqual({
      kind: 'unmeasured',
      runner: 'codex',
      why: 'Codex logged no token counts, and its rate limits are percentages, not dollars',
    })
  })

  it('does not turn an Antigravity log with no tokens into zero dollars', () => {
    expect(runnerSpend('agy')).toEqual({
      kind: 'unmeasured',
      runner: 'agy',
      why: 'Antigravity logged no token counts, and it logs no rate limits or dollars',
    })
  })

  it('leaves Claude to its status line, which prints dollars', () => {
    expect(runnerSpend('claude_code')).toBeNull()
  })

  it.each(RUNNER_KINDS)('never writes a dollar zero for %s', (runner) => {
    const spend = runnerSpend(runner)
    if (spend === null) return
    expect(spend.kind).toBe('unmeasured')
    expect(measuredDollars(spend)).toBeNull()
    expect(spend.kind === 'unmeasured' && spend.why.length > 0).toBe(true)
  })
})

describe('usage readings', () => {
  it('keeps the unit beside an available figure', () => {
    expect(codexWindow.unavailableReason).toBeNull()
    expect(codexWindow.unit).toBe('percent')
    expect(codexWindow.used).toBe(43)
  })

  it('carries a reason and no figure when the value was unavailable', () => {
    expect(agyWindow.used).toBeNull()
    expect(agyWindow.unavailableReason).toBe('no_rate_limits_in_logs')
  })

  it('narrows on the reason', () => {
    const used = (r: RunnerUsageReading): number | string => r.used ?? r.unavailableReason
    expect(used(codexWindow)).toBe(43)
    expect(used(agyWindow)).toBe('no_rate_limits_in_logs')
  })

  it('refuses an available reading with no figure', () => {
    // @ts-expect-error A reading with no reason must carry a figure.
    const r: RunnerUsageReading = { ...codexWindow, used: null }
    expect(r.used).toBeNull()
  })

  it('refuses an unavailable reading that carries a figure', () => {
    // @ts-expect-error An unavailable reading has no figure, not a zero one.
    const r: RunnerUsageReading = { ...agyWindow, used: 0 }
    expect(r.used).toBe(0)
  })

  it('refuses a runner Runs does not read', () => {
    // @ts-expect-error Copilot stayed behind with its AIC unit.
    const r: RunnerUsageReading = { ...codexWindow, runner: 'copilot' }
    expect(r.runner).toBe('copilot')
  })

  it('refuses assigning a percent reading to a dollars field', () => {
    const percentReading: Extract<RunnerUsageReading, { readonly unavailableReason: null }> & {
      readonly unit: 'percent'
    } = {
      ...codexWindow,
      unit: 'percent',
      used: 43,
      unavailableReason: null,
    }
    // @ts-expect-error A percent reading cannot be assigned to a dollars reading.
    const asDollarsReading: RunnerUsageReading & { readonly unit: 'dollars' } = percentReading
    // @ts-expect-error A percent reading's raw number cannot be assigned to a Dollars field.
    const d: Dollars = percentReading.used
    expect(asDollarsReading.unit).toBe('percent')
    expect(d).toBe(43)
  })
})
