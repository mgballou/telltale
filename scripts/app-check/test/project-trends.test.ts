import { expect, it, vi } from 'vitest'

import { assertOwnFigures } from '../checks/project-trends.ts'

vi.mock('../../app-check-m2/index.ts', () => ({ pickRange: vi.fn(), prepare: vi.fn() }))

const DAY = 86_400_000
const MINUTE = 60_000

/** Charts over one figure a day each, with `dots` in place of the columns' own where given. */
const chart = (per: number, values: readonly number[], dots = values.map((v) => Math.ceil(v / per))) =>
  ({ per, columns: values.map((value, i) => ({ start: i * DAY, x: i, value, dots: dots[i] ?? 0 })) })
const page = (days: readonly (readonly [runs: number, tokens: number, active: number])[]) =>
  ({ buckets: days.map(([runs, tokens, active], i) => ({ start: i * DAY, runs, tokens, active, runIds: runs })) })

it('takes two charts of the same shape when each draws its own figures', () => {
  // One run of 1,000 tokens and 30 seconds: 1, 10 and 1 dots.
  const one = [chart(1, [0, 1]), chart(100, [0, 1000]), chart(MINUTE, [0, 30_000])]
  expect(one.map((c) => c.columns[1]?.dots)).toEqual([1, 10, 1])
  expect(() => { assertOwnFigures(page([[0, 0, 0], [1, 1000, 30_000]]), one) }).not.toThrow()
  // Ten runs of 100 tokens and a minute: 10 dots on all three.
  const same = [chart(1, [10]), chart(100, [1000]), chart(MINUTE, [10 * MINUTE])]
  expect(new Set(same.map((c) => c.columns[0]?.dots))).toEqual(new Set([10]))
  expect(() => { assertOwnFigures(page([[10, 1000, 10 * MINUTE]]), same) }).not.toThrow()
  // Runs with no token count: an empty chart beside two of one dot.
  expect(() => { assertOwnFigures(page([[1, 0, 30_000]]), [chart(1, [1]), chart(1, [0]), chart(MINUTE, [30_000])]) }).not.toThrow()
})

it('rejects a chart that draws another chart’s figures or dots', () => {
  const reply = page([[2, 1000, 30_000]])
  const runs = chart(1, [2])
  const tokens = chart(100, [1000])
  expect(() => { assertOwnFigures(reply, [runs, tokens, chart(1, [2])]) }).toThrow()
  expect(() => { assertOwnFigures(reply, [runs, tokens, chart(MINUTE, [30_000], [2])]) }).toThrow('The activeHours dots do not stand for its figures')
  expect(() => { assertOwnFigures(reply, [runs, tokens]) }).toThrow()
})
