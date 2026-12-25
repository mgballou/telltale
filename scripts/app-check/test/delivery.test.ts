import { expect, it, vi } from 'vitest'

import { assertNothingMeasured } from '../checks/delivery.ts'

vi.mock('../../app-check-m2/index.ts', () => ({ pickRange: vi.fn(), prepare: vi.fn(), settled: vi.fn() }))

/** The totals panel of the sample change that was merged with no usage in its log. */
const PANEL = {
  'Est. $': 'Unknown',
  Tokens: 'Unknown',
  'Est. $ for each delivery': 'Undefined',
  // True zeros: one attempt, and no question asked.
  Retries: '0',
  'Waited on you': '0s',
}
const shown = (changed: Record<string, string> = {}) =>
  Object.entries({ ...PANEL, ...changed }).map(([label, value]) => ({ label, value }))

it('accepts unknown figures beside true zeros', () => {
  expect(() => { assertNothingMeasured(shown()) }).not.toThrow()
})

it.each([
  ['Tokens', '0'],
  ['Tokens', '0+'],
  ['Tokens', ''],
  ['Est. $', '0'],
  ['Est. $', '$0.00'],
  ['Est. $ for each delivery', '0'],
])('refuses "%s" that reads "%s" when nobody measured it', (label, value) => {
  expect(() => { assertNothingMeasured(shown({ [label]: value })) }).toThrow(`"${label}" reads ${value}, expected Un`)
})

it('refuses a panel that lost the figure', () => {
  expect(() => { assertNothingMeasured(shown().filter((f) => f.label !== 'Tokens')) }).toThrow('"Tokens" reads nothing')
})
