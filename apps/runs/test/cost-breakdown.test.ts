import { describe, expect, it } from 'vitest'

import { roundedCosts } from '../src/components/cost-breakdown'

describe('cost breakdown display', () => {
  it('allocates cents without assigning a dollar amount to unknown usage', () => {
    const shown = roundedCosts([
      { id: 'input', label: 'Fresh input', dollars: 0.104, tokens: 1 },
      { id: 'output', label: 'Output', dollars: 0.104, tokens: 2 },
      { id: 'read', label: 'Cache reads', unpriced: true, tokens: 3 },
    ])
    expect([...shown.values()]).toEqual(['$0.11', '$0.10'])
  })

  it('uses the same half-cent rounding as the total', () => {
    const shown = roundedCosts([{ id: 'input', label: 'Fresh input', dollars: 1.005, tokens: 1 }])
    expect(shown.get('input')).toBe('$1.01')
  })
})
