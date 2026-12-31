// The checks wait for a page that is still loading or still drawing, instead of reading it early.
import { expect, it, vi } from 'vitest'

import type { CheckContext } from '../check-api.ts'
import { compareDrawn } from '../checks/walk.ts'
import { settled } from '../../app-check-m2/index.ts'

const DRAWN = { cells: 5, galaxies: 2, sparklines: 5, headed: true }

/** A Compare page that answers each read with the next of `reads`, and then with the last. */
function comparePage(reads: readonly (typeof DRAWN)[]) {
  let n = 0
  const found = { waitFor: () => Promise.resolve(), first: () => found, count: () => Promise.resolve(reads[Math.min(n++, reads.length - 1)]?.cells ?? 0) }
  return {
    evaluate: () => Promise.resolve(reads[Math.min(n++, reads.length - 1)]),
    waitForTimeout: () => Promise.resolve(),
    getByTestId: () => found,
    getByRole: () => found,
    locator: () => found,
  }
}
const context = (page: unknown): CheckContext => ({ page } as unknown as CheckContext)

it('waits past the old figures and the empty table when Compare switches scope', async () => {
  const page = comparePage([{ ...DRAWN, headed: false }, { cells: 0, galaxies: 2, sparklines: 0, headed: true }, DRAWN])
  await expect(compareDrawn(context(page), 'All projects')).resolves.toBeUndefined()
})

it('says what Compare drew when it never finishes', async () => {
  const now = vi.spyOn(Date, 'now')
  let at = 0
  now.mockImplementation(() => (at += 10_000))
  await expect(compareDrawn(context(comparePage([{ ...DRAWN, cells: 4 }])))).rejects.toThrow('Compare drew {"cells":4')
  now.mockRestore()
})

it('reads the Index only after the page has loaded', async () => {
  let loaded = false
  const page = {
    waitForLoadState: () => { loaded = true; return Promise.resolve() },
    evaluate: () => Promise.reject(new Error(loaded ? 'read after the load' : 'Execution context was destroyed')),
  }
  await expect(settled(context(page), 1)).rejects.toThrow('read after the load')
})
