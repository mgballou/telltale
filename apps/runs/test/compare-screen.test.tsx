// @vitest-environment jsdom
import { instant } from 'agent-logs'
import { expect, it } from 'vitest'

import { hashOf, parseHash } from '../src/routes'
import { WEB } from './project-fixtures'

it('round trips a scoped comparison and both half-open periods', () => {
  const route = {
    screen: 'compare', projectId: WEB,
    periods: {
      periodA: { start: instant(1000), end: instant(2000) },
      periodB: { start: instant(3000), end: instant(5000) },
    },
  } as const
  expect(parseHash(hashOf(route))).toEqual(route)
  expect(parseHash('#/compare?a=9,2&b=3,4')).toEqual({ screen: 'compare' })
})
