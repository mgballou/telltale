import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CheckContext } from '../check-api.ts'
import walk from '../checks/walk.ts'

vi.mock('../../app-check-m1/sources-edit.ts', () => ({ pickAndAdd: vi.fn() }))
vi.mock('../../app-check-m2/index.ts', () => ({ pickRange: vi.fn(), prepare: vi.fn(), settled: vi.fn() }))
vi.mock('../checks/project-shell.ts', () => ({ openProject: vi.fn() }))
vi.mock('../../app-check-m2/corpus.ts', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  return {
    MANIFEST: 'manifest.json',
    teamPlan: vi.fn(),
    writeCorpus: (out: string) => {
      fs.mkdirSync(out, { recursive: true })
      fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ runs: 0, roots: [] }))
    },
  }
})

/** What the delivery screen holds: an answer, or the reader's error in its place. */
type Delivery = 'Unknown' | 'error'
const REFUSED = 'Could not answer for this run (internal).'

interface Found {
  readonly count: () => Promise<number>
  readonly waitFor: (options?: { state?: string }) => Promise<void>
  readonly innerText: () => Promise<string>
  readonly or: (other: Found) => Found
  readonly first: () => Found
  readonly nth: () => Found
  readonly locator: (selector: string) => Found
  readonly getByTestId: (id: string) => Found
  readonly getByRole: (role: string) => Found
  readonly getByLabel: () => Found
  readonly click: () => Promise<void>
  readonly press: () => Promise<void>
  readonly focus: () => Promise<void>
}

/** A page where everything is there and every action works, but for what `delivery` leaves out. */
function fakePage(delivery: Delivery) {
  const counts: Readonly<Record<string, number>> = {
    'td[data-polarity]': 5,
    '[data-testid="galaxy-field"][data-mode="compareSnapshot"]': 2,
  }
  const found = (count: number, text = ''): Found => ({
    count: () => Promise.resolve(count),
    waitFor: (options) => count > 0 || options?.state === 'detached' ? Promise.resolve() : Promise.reject(new Error('Timeout: nothing matched')),
    innerText: () => Promise.resolve(text),
    // Either locator will do, and `first()` of the pair is still the pair.
    or: (other) => {
      const either: Found = { ...found(count, text), first: () => either, waitFor: (options) => count > 0 ? Promise.resolve() : other.waitFor(options) }
      return either
    },
    first: () => found(count, text),
    nth: () => found(count, text),
    locator: (selector) => found(counts[selector] ?? 1),
    getByTestId: (id) => {
      if (id === 'delivery-why') return found(delivery === 'error' ? 0 : 1)
      if (id === 'delivery-answer') return found(delivery === 'error' ? 0 : 1, `?\n${delivery}`)
      return found(id === 'sparkline' ? 5 : 1)
    },
    getByRole: (role) => role === 'alert' ? found(delivery === 'error' ? 1 : 0, REFUSED) : found(1),
    getByLabel: () => found(1),
    click: () => Promise.resolve(),
    press: () => Promise.resolve(),
    focus: () => Promise.resolve(),
  })
  return {
    ...found(1),
    on: () => undefined,
    keyboard: { press: () => Promise.resolve() },
    screenshot: () => Promise.resolve(),
    // A clipping measure takes an argument; the hash and the overflow reads take none.
    evaluate: (_: unknown, arg?: unknown) => Promise.resolve(arg === undefined ? 0 : { cells: 1, cut: 0, first: '' }),
  }
}

/** A context that runs the steps whose names start with `only`, and passes over the rest. */
function fakeContext(delivery: Delivery, only: string | null) {
  const ran: string[] = []
  const ctx = {
    page: fakePage(delivery),
    step: async (name: string, fn: () => Promise<unknown>) => {
      if (only === null || !name.startsWith(only)) return
      await fn()
      ran.push(name)
    },
    screenshot: vi.fn(),
    info: vi.fn(),
    timing: vi.fn(),
  }
  return { ctx: ctx as unknown as CheckContext, ran, info: ctx.info }
}

let shared = ''
let profile = ''
beforeEach(() => {
  shared = mkdtempSync(join(tmpdir(), 'walk-public-'))
  profile = mkdtempSync(join(tmpdir(), 'walk-profile-'))
  vi.stubEnv('PUBLIC', shared)
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of [shared, profile]) rmSync(dir, { recursive: true, force: true })
})

describe('the walk’s corpus folder', () => {
  it('leaves what was under PUBLIC through setup and teardown', async () => {
    const marker = join(shared, 'telltale-walk', 'keep.txt')
    mkdirSync(join(shared, 'telltale-walk'))
    writeFileSync(marker, 'someone else’s')

    walk.prepare?.(profile, [])
    expect(readFileSync(marker, 'utf8')).toBe('someone else’s')
    expect(readdirSync(shared)).toHaveLength(2)

    await walk.run(fakeContext('Unknown', null).ctx)
    expect(readFileSync(marker, 'utf8')).toBe('someone else’s')
    expect(readdirSync(shared)).toEqual(['telltale-walk'])
  })

  it('takes a new folder each time, and removes it on exit when a step fails', async () => {
    const atExit = vi.spyOn(process, 'once')
    walk.prepare?.(profile, [])
    const first = readdirSync(shared)
    await walk.run(fakeContext('Unknown', null).ctx)
    walk.prepare?.(profile, [])
    expect(readdirSync(shared)).not.toEqual(first)

    await expect(walk.run(fakeContext('error', 'mouse: a row opens its run').ctx)).rejects.toThrow()
    const [event, remove] = atExit.mock.lastCall ?? []
    expect(event).toBe('exit')
    remove?.(0)
    expect(readdirSync(shared)).toEqual([])
    atExit.mockRestore()
  })
})

describe.each(['mouse: a row opens its run', 'keys: F opens a project'])('"Did it ship?" in "%s…"', (step) => {
  beforeEach(() => { walk.prepare?.(profile, []) })

  it('fails with the alert when the reader cannot answer', async () => {
    const { ctx, ran } = fakeContext('error', step)
    await expect(walk.run(ctx)).rejects.toThrow(`"Did it ship?" did not answer: ${REFUSED}`)
    expect(ran).toEqual([])
  })

  it('passes on an answer of Unknown', async () => {
    const { ctx, ran, info } = fakeContext('Unknown', step)
    await walk.run(ctx)
    expect(ran).toHaveLength(1)
    expect(info).toHaveBeenCalledWith('Did it ship?', '? Unknown')
  })
})
