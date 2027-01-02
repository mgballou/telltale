import { expect, it, vi } from 'vitest'

import type { CheckContext } from '../check-api.ts'
import keyboard from '../checks/keyboard.ts'

it('waits for runs before pressing Enter after returning from Sources', async () => {
  let expected = 0
  let returned = false
  let mode = 'index'
  const field = () => ({ mode, cursor: 'selected', focused: true, expected })
  const evaluate = vi.fn()
    .mockResolvedValueOnce(true) // Focus is on the All projects breadcrumb.
    .mockImplementationOnce(field) // Tab has already reached the canvas.
    .mockImplementationOnce(field) // Focus and cursor are already set, with zero runs.
    .mockImplementationOnce(() => {
      expected = 1
      return field()
    })
    .mockResolvedValueOnce(0) // Camera marks before Enter.
    .mockImplementationOnce(field) // Project is drawn after Enter.
    .mockResolvedValueOnce({ frames: 1, interrupted: false })
    .mockImplementationOnce(field)
  const press = vi.fn((key: string) => {
    if (key === 'Escape') mode = 'index'
    else if (!returned) returned = true
    else {
      expect(expected, 'Enter reached an empty Index').toBeGreaterThan(0)
      mode = 'project'
    }
  })
  const waitFor = vi.fn()
  const ctx = {
    page: {
      evaluate,
      keyboard: { press },
      getByRole: () => ({ first: () => ({ evaluate }) }),
      getByTestId: () => ({ waitFor }),
      emulateMedia: vi.fn(),
    },
    step: async (name: string, run: () => Promise<void>) => {
      if (name.startsWith('reduced motion:')) await run()
    },
  } as unknown as CheckContext

  await keyboard.run(ctx)
  expect(press.mock.calls).toEqual([['Enter'], ['Enter'], ['Escape']])
})
