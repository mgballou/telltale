import { describe, expect, it } from 'vitest'

import { LIMITS, readShareSummary, shareSummaryOf } from '../src/index.js'
import { madeUpRun } from './made-up-run.js'

type Loose = Record<string, unknown>

const summary = shareSummaryOf(madeUpRun())
const good = (): Loose => structuredClone(summary)
const refusalOf = (value: unknown) => {
  const read = readShareSummary(value)
  return read.ok ? null : read.refusal
}

describe('readShareSummary', () => {
  it('accepts a summary', () => {
    expect(readShareSummary(good())).toEqual({ ok: true, summary })
  })

  it('refuses a text field anywhere, and names it', () => {
    const at = (list: string, extra: Loose): Loose => ({
      ...good(), [list]: (good()[list] as Loose[]).map((item, i) => (i === 1 ? { ...item, ...extra } : item)),
    })
    const rule = 'not a field of this format'
    expect(refusalOf({ ...good(), title: 'Fix the login' })).toEqual({ field: 'title', value: '"Fix the login"', rule })
    expect(refusalOf(at('steps', { command: 'ls' }))).toEqual({ field: 'steps[1].command', value: '"ls"', rule })
    expect(refusalOf(at('lanes', { type: 'x' }))).toEqual({ field: 'lanes[1].type', value: '"x"', rule })
    expect(refusalOf(at('waits', { reply: 'x' }))).toEqual({ field: 'waits[1].reply', value: '"x"', rule })
    expect(refusalOf({ ...good(), tokens: { kind: 'unmeasured', why: 'x' } })).toEqual({ field: 'tokens.why', value: '"x"', rule })
    expect(refusalOf({ ...good(), cost: { kind: 'unmeasured', why: 'x' } })).toEqual({ field: 'cost.why', value: '"x"', rule })
  })

  it('names the field, the value and the rule of a bad value', () => {
    const step = (change: Loose): Loose => ({ ...good(), steps: [{ ...summary.steps[0], ...change }] })
    expect(refusalOf(step({ tool: 'mcp__quiet-harbor__read' }))).toEqual({
      field: 'steps[0].tool', value: '"mcp__quiet-harbor__read"', rule: 'a name on the shared list',
    })
    expect(refusalOf(step({ at: -1 }))).toEqual({ field: 'steps[0].at', value: '-1', rule: 'a whole number from 0 to 316224000000' })
    expect(refusalOf(step({ ms: 'long' }))?.rule).toBe('a whole number from 0 to 316224000000, or null')
    expect(refusalOf(step({ failed: 'no' }))).toEqual({ field: 'steps[0].failed', value: '"no"', rule: 'true or false' })
    expect(refusalOf(step({ lane: 4 }))).toEqual({ field: 'steps[0].lane', value: '4', rule: 'a lane this summary has, 0 to 3' })
    expect(refusalOf({ ...good(), models: ['quiet-harbor-7b'] })).toEqual({
      field: 'models[0]', value: '"quiet-harbor-7b"', rule: 'a known model name, or Other model',
    })
    expect(refusalOf({ ...good(), version: 2 })).toEqual({ field: 'version', value: '2', rule: 'the number 1' })
    expect(refusalOf({ ...good(), runner: undefined })).toEqual({
      field: 'runner', value: 'missing', rule: 'one of claude_code, codex, agy',
    })
    expect(refusalOf({ ...good(), tokens: { kind: 'some' } })).toMatchObject({ rule: 'tokens of kind measured or unmeasured' })
    expect(refusalOf({ ...good(), cost: { kind: 'priced', dollars: 0.1234567, pricesAsOf: null } })).toMatchObject({
      field: 'cost.dollars', value: '0.1234567',
    })
    expect(refusalOf({ ...good(), cost: { kind: 'unpriced', pricesAsOf: 'soon' } })).toEqual({
      field: 'cost.pricesAsOf', value: '"soon"', rule: 'a date as YYYY-MM-DD, or null',
    })
  })

  it('refuses what is not a summary at all', () => {
    for (const value of [null, 7, 'text', [], true]) expect(refusalOf(value)).toMatchObject({ field: 'summary', rule: 'an object' })
  })

  it('cuts a long field name and a long value short', () => {
    const refusal = refusalOf({ ...good(), ['k'.repeat(5_000)]: 'v'.repeat(5_000) })
    expect(refusal?.field).toHaveLength(41)
    expect(refusal?.value).toHaveLength(41)
  })

  it('refuses a key that would change the object’s prototype', () => {
    const sent: unknown = JSON.parse(JSON.stringify(summary).replace('{', '{"__proto__":{"note":"x"},'))
    expect(refusalOf(sent)).toEqual({ field: '__proto__', value: '{"note":"x"}', rule: 'not a field of this format' })
  })

  it('refuses a value nested too deep to write out', () => {
    const deep: unknown = JSON.parse('['.repeat(200_000) + ']'.repeat(200_000))
    expect(refusalOf({ ...summary, title: deep })).toEqual({ field: 'title', value: 'a value nested too deep to show', rule: 'not a field of this format' })
    expect(refusalOf({ ...summary, wallMs: deep })?.field).toBe('wallMs')
  })

  it('refuses a list over its limit without reading the items', () => {
    const trap = new Proxy({}, { ownKeys: () => { throw new Error('read an item') }, get: () => { throw new Error('read an item') } })
    for (const field of ['steps', 'lanes', 'waits', 'idleGaps', 'models'] as const) {
      const long = Array<unknown>(LIMITS[field] + 1).fill(trap)
      expect(refusalOf({ ...good(), [field]: long })).toEqual({
        field, value: `${String(LIMITS[field] + 1)} items`, rule: `a list of at most ${String(LIMITS[field])}`,
      })
    }
  })
})
