import { expect, it, vi } from 'vitest'

import type { CheckContext } from '../check-api.ts'
import { openProject } from '../checks/project-shell.ts'

vi.mock('../../app-check-m2/index.ts', () => ({
  pickRange: vi.fn(),
  prepare: vi.fn(),
  settled: vi.fn(),
  canvasBox: () => ({ left: 0, top: 0, width: 600, height: 700 }),
}))

it.each(['F', 'double-click'] as const)('keeps the repository identifier out of %s output and errors', async (via) => {
  const id = '/fictional/repositories/moon-garden'
  const evaluate = vi.fn()
    .mockResolvedValueOnce({ id, dx: 0, dy: 0 })
    .mockResolvedValueOnce(id)
    .mockResolvedValueOnce(1200)
    .mockResolvedValueOnce({ dots: 3, expected: 3 })
  const info = vi.fn()
  const ctx = {
    page: {
      evaluate,
      keyboard: { press: vi.fn() },
      mouse: { dblclick: vi.fn() },
      waitForFunction: vi.fn(),
      url: () => `#/project/${encodeURIComponent(id)}`,
      getByLabel: () => ({ boundingBox: () => ({ width: 600 }) }),
    },
    info,
    timing: vi.fn(),
  } as unknown as CheckContext
  await openProject(ctx, via)
  expect(info).toHaveBeenCalledWith(via, 'canvas 600×700, drawer 600, 3 dots')
  if (via === 'double-click') {
    evaluate.mockResolvedValueOnce({ id, dx: 0, dy: 0 }).mockResolvedValueOnce('/fictional/repositories/other')
    await expect(openProject(ctx, via)).rejects.toThrow(/^Double-click opened the wrong project$/)
  }
})
