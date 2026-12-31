import { expect, it } from 'vitest'

import { assertRiverLegend } from '../../app-check-m2/river.ts'

const baseLegend = ['Read', 'Command', 'Edit', 'Web', 'Sub-agent start', 'Other', 'Wait']

it.each([
  { suffix: [] },
  { suffix: ['Failed'] },
  { suffix: ['Limit stop'] },
  { suffix: ['Failed', 'Limit stop'] },
])('accepts the river legend with suffix $suffix', ({ suffix }) => {
  expect(() => assertRiverLegend([...baseLegend, ...suffix])).not.toThrow()
})

it('reports the actual legend when the optional entries are out of order', () => {
  const legend = [...baseLegend, 'Limit stop', 'Failed']
  expect(() => assertRiverLegend(legend)).toThrow(`The legend reads ${legend.join('|')}`)
})
