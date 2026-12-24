// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'

import { StackedBar } from '../src/components/stacked-bar'

afterEach(cleanup)

it('exposes a narrow segment on focus and hover', () => {
  render(<StackedBar segments={[{ id: 'Web', value: 2, sharePercent: 0.5, color: '#2DD4BF', label: 'Web 0.5%' }]} />)
  const segment = screen.getByLabelText('Web: 0.5%')
  fireEvent.focus(segment)
  expect(screen.getByRole('tooltip').textContent).toBe('Web · 2 (0.5%)')
  fireEvent.keyDown(segment, { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).toBeNull()
  fireEvent.mouseEnter(segment)
  expect(screen.getByRole('tooltip').textContent).toBe('Web · 2 (0.5%)')
})
