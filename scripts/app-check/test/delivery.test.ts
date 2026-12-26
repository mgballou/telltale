import { expect, it, vi } from 'vitest'

import type { CheckContext } from '../check-api.ts'
import delivery, { assertNothingMeasured } from '../checks/delivery.ts'

vi.mock('../../app-check-m2/index.ts', () => ({ pickRange: vi.fn(), prepare: vi.fn(), settled: vi.fn() }))
vi.mock('../checks/project-shell.ts', () => ({ openProject: vi.fn() }))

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

const MERGED_STEP = 'a merged change nobody used reads Unknown'

/** Runs the check's step for the merged change over a stand-in page that shows these figures. */
async function runMergedStep(figures: ReturnType<typeof shown>): Promise<void> {
  const elements = figures.map(({ label, value }) => ({ getAttribute: () => label, querySelector: () => ({ textContent: value }) }))
  // Every locator is the same stand-in: the step's answer, its reason and its totals panel.
  const locator = {
    click: async () => {},
    waitFor: async () => {},
    textContent: async () => 'It was merged, which is not a use.',
    getByRole: () => locator,
    getByTestId: () => locator,
    evaluateAll: async (read: (found: typeof elements) => unknown) => read(elements),
  }
  const ran: string[] = []
  await delivery.run({
    args: [],
    page: { getByRole: () => locator, getByTestId: () => locator, locator: () => locator },
    info: () => {},
    screenshot: async () => '',
    step: async (name: string, fn: () => Promise<unknown>) => {
      if (name !== MERGED_STEP) return
      ran.push(name)
      await fn()
    },
  } as unknown as CheckContext)
  expect(ran).toEqual([MERGED_STEP])
}

it('passes the merged change when its totals panel reads unknown', async () => {
  await expect(runMergedStep(shown())).resolves.toBeUndefined()
})

it('fails the merged change when its totals panel reads a bare zero', async () => {
  await expect(runMergedStep(shown({ Tokens: '0' }))).rejects.toThrow('"Tokens" reads 0, expected Unknown')
})
