// The wait step of `step-detail` over a fake app: its own helpers open a run, find the wait's
// row, click it and read the page. Every run here is made up.

import { describe, expect, it } from 'vitest'

import { checkWait } from '../../app-check-m2/step-detail.ts'
import { readDetail, readRows } from '../../app-check-m2/record-ui.ts'
import type { CheckContext } from '../check-api.ts'

interface FakeRun {
  readonly runId: string
  /** Waits drawn as gaps, and waits squeezed inside a break. */
  readonly gaps: readonly string[]
  readonly inBreaks: readonly string[]
}

const RUN_A: FakeRun = { runId: 'fixture:run-a', gaps: ['a-1'], inBreaks: ['a-2'] }
/** Stands for the pricing fixture: it has waits too, and another count of them. */
const RUN_B: FakeRun = { runId: 'fixture:run-b', gaps: ['b-1', 'b-2'], inBreaks: ['b-3'] }

const frameOf = (run: FakeRun): Record<string, unknown> => ({ runId: run.runId, waitGaps: run.gaps.map((id) => ({ id })), waitsInBreaks: run.inBreaks })

/**
 * The app with `onScreen` open. Opening a run draws it and marks its first frame. With `stale`,
 * opening leaves the screen as it is and hands back that run's old frame.
 */
function fakeApp(onScreen: FakeRun, stale?: FakeRun) {
  let visible = onScreen
  let hash = `#/run/${encodeURIComponent(onScreen.runId)}`
  let selected: string | null = null
  let marks: { name: string; at: number; detail: Record<string, unknown> }[] = []
  const said: string[] = []

  const navigate = (to: string): void => {
    hash = to
    selected = null
    const run = [RUN_A, RUN_B].find((r) => to === `#/run/${encodeURIComponent(r.runId)}`)
    if (run === undefined) return
    if (stale === undefined) visible = run
    marks.push({ name: 'runs:river-frame', at: performance.now(), detail: frameOf(stale ?? run) })
  }

  const evaluate = async (what: string | (() => unknown)): Promise<unknown> => {
    if (typeof what === 'function') {
      if (what === readRows) return [...visible.gaps, ...visible.inBreaks].map((id) => ({ id, tone: 'wait', cells: [], dot: false, selected: id === selected }))
      if (what === readDetail) return { step: selected ?? '', heading: 'Wait · 1m', prompt: true }
      if (what.name === 'readRiver') return { status: 'ready', state: { runId: visible.runId, selectedWait: selected } }
      return String(what).includes('location.hash') ? hash : undefined
    }
    if (what.includes('getEntriesByName')) {
      const due = marks
      marks = []
      return due
    }
    const to = /const t = performance\.now\(\); window\.location\.hash = ("[^"]*")/.exec(what)?.[1]
    if (to !== undefined) {
      const t = performance.now()
      navigate(JSON.parse(to) as string)
      return t
    }
    if (what === "window.location.hash = '#/'") navigate('#/')
    return false
  }

  const locator = (selector: string) => {
    const id = /data-row-id="([^"]+)"/.exec(selector)?.[1] ?? null
    return {
      scrollIntoViewIfNeeded: () => Promise.resolve(),
      first: () => ({
        click: () => {
          selected = id
          return Promise.resolve()
        },
      }),
    }
  }

  const ctx = {
    page: { evaluate, locator, waitForFunction: () => Promise.resolve() },
    timeoutSeconds: 1,
    info: (name: string, value: string) => said.push(`${name}: ${value}`),
  } as unknown as CheckContext
  return { ctx, said }
}

describe('the wait step of step-detail', () => {
  it('counts each run’s own waits after the pricing fixture was on screen', async () => {
    const app = fakeApp(RUN_B)
    await checkWait(app.ctx, RUN_A.runId)
    await checkWait(app.ctx, RUN_B.runId)
    expect(app.said.map((line) => /(\d+) waits drawn/.exec(line)?.[1])).toEqual(['2', '3'])
  })

  it('fails when the first run’s old frame is reused with the pricing fixture on screen', async () => {
    const app = fakeApp(RUN_B, RUN_A)
    await expect(checkWait(app.ctx, RUN_A.runId)).rejects.toThrow('a different run')
  })
})
