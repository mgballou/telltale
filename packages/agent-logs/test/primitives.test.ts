import { describe, expect, it } from 'vitest'

import { InvalidIdentifier, InvalidQuantity } from '../src/errors.js'
import type { ProjectId, RunId, SessionId, SourceId, StepId } from '../src/primitives.js'
import {
  NO_DOLLARS,
  addTo,
  atPoints,
  costPerPoint,
  dollars,
  hours,
  instant,
  isAtLeast,
  mins,
  minusDollars,
  percent,
  plusDollars,
  projectId,
  runId,
  secs,
  sessionId,
  shortfall,
  since,
  sourceId,
  stepId,
} from '../src/primitives.js'

/**
 * Lifted from `orrery/packages/deciding/test/primitives.test.ts`
 * (3490109), cut to the kept types (`TaskId`, `AbsPath`, `Url` and `InvalidPath`
 * were trimmed out in `rx-pricing`), and extended for `RunId`, `SessionId`,
 * `SourceId`, `StepId` and `ProjectId`.
 */

describe('identifiers', () => {
  it('accepts an ordinary id for each kept identifier kind', () => {
    const r: RunId = runId('style-transfer-feminine-presentation')
    const ses: SessionId = sessionId('session-1')
    const src: SourceId = sourceId('claude-local')
    const st: StepId = stepId('step-42')
    const pr: ProjectId = projectId('run-explorer-lab')

    expect(r).toBe('style-transfer-feminine-presentation')
    expect(ses).toBe('session-1')
    expect(src).toBe('claude-local')
    expect(st).toBe('step-42')
    expect(pr).toBe('run-explorer-lab')
  })

  it('refuses an empty id', () => {
    expect(() => runId('')).toThrow(InvalidIdentifier.empty('A run id'))
    expect(() => sessionId('')).toThrow(InvalidIdentifier.empty('A session id'))
    expect(() => sourceId('')).toThrow(InvalidIdentifier.empty('A source id'))
    expect(() => stepId('')).toThrow(InvalidIdentifier.empty('A step id'))
    expect(() => projectId('')).toThrow(InvalidIdentifier.empty('A project id'))
  })

  it('refuses a padded or whitespace-only id', () => {
    expect(() => runId(' one ')).toThrow(InvalidIdentifier.padded('A run id', ' one '))
    expect(() => stepId(' step-1 ')).toThrow(InvalidIdentifier.padded('A step id', ' step-1 '))
    expect(() => stepId('   ')).toThrow(InvalidIdentifier.padded('A step id', '   '))
    expect(() => projectId('\tproj\n')).toThrow(
      InvalidIdentifier.padded('A project id', '\tproj\n'),
    )
  })

  it('does not assign a RunId to a StepId', () => {
    const r: RunId = runId('run-1')
    // @ts-expect-error Branded identifiers must not assign across kinds.
    const s: StepId = r
    expect(s).toBe('run-1')
  })
})

describe('time', () => {
  it('adds a span to an instant', () => {
    expect(addTo(instant(0), hours(5))).toBe(18_000_000)
  })

  it('reports a positive span for a later instant', () => {
    expect(since(instant(60_000), instant(0))).toBe(60_000)
  })

  it('reports a negative span for an earlier instant', () => {
    expect(since(instant(0), instant(60_000))).toBe(-60_000)
  })

  it('converts minutes', () => {
    expect(mins(10)).toBe(600_000)
  })

  it('converts seconds', () => {
    expect(secs(20)).toBe(20_000)
  })

  it('refuses a fractional instant', () => {
    expect(() => instant(1.5)).toThrow(InvalidQuantity.notInteger('An instant', 1.5))
  })
})

describe('money', () => {
  it('starts at nothing', () => {
    expect(NO_DOLLARS).toBe(0)
  })

  it('adds', () => {
    expect(plusDollars(dollars(9.42), dollars(4.58))).toBeCloseTo(14)
  })

  it('never goes below nothing', () => {
    expect(minusDollars(dollars(3), dollars(10))).toBe(0)
  })

  it('reports a shortfall as its own reading', () => {
    expect(shortfall(dollars(14), dollars(3))).toBe(11)
  })

  it('prices window points at a learned rate', () => {
    expect(atPoints(percent(43), costPerPoint(0.39))).toBeCloseTo(16.77)
  })

  it('compares', () => {
    expect(isAtLeast(dollars(14), dollars(14))).toBe(true)
  })

  it('refuses a negative amount', () => {
    expect(() => dollars(-1)).toThrow(InvalidQuantity.negative('A dollar amount', -1))
  })

  it('refuses a percentage past 100', () => {
    expect(() => percent(101)).toThrow(InvalidQuantity.outOfRange('A percentage', 101, 0, 100))
  })
})
