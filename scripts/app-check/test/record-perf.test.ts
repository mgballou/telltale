import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

import { duration, runId as toRunId, stepId } from 'agent-logs'
import { afterEach, describe, expect, it } from 'vitest'

import type { EventMessage, ReplyMessage } from '../../../apps/runs/src/reader/api.ts'
import { CALL_MARK, markedTransport } from '../../../apps/runs/src/reader/call-marks.ts'

import type { Mark } from '../../app-check-m1/scan.ts'
import { apiMisses, collectApiReplies, frameMisses, heapMisses, heapUsed, openMisses, playbackReachedEnd, readerReply, lookalikes, startApiSample } from '../../app-check-m2/record-perf.ts'
import { frameTiming } from '../../app-check-m2/record-ui.ts'
import type { CheckContext } from '../check-api.ts'

describe('record-perf playback completion', () => {
  it('rejects a mid-run pause and accepts a completed play', () => {
    expect(playbackReachedEnd({ playing: false, playheadU: 0.6 })).toBe(false)
    expect(playbackReachedEnd({ playing: true, playheadU: 1 })).toBe(false)
    expect(playbackReachedEnd({ playing: false, playheadU: 1 })).toBe(true)
  })
})

const reply = (at: number, ok: boolean, runId = 'run-a', call = 'getRecordView'): Mark => ({ name: 'runs:record-call', at, detail: { n: 1, call, runId, ok, readerMs: ok ? 40 : null } })

describe('record-perf reader reply', () => {
  it('finds no reply when only a page mark exists', () => {
    expect(readerReply([], 'run-a', 1000)).toBeNull()
    expect(openMisses({ label: 'largest', route: 'palette', replyMs: null, frameMs: 500, replyBudget: 2000 })).toEqual(['largest had no successful reader reply after Enter'])
  })

  it('skips a failed reply and times the successful one', () => {
    const found = readerReply([reply(1030, false), reply(3100, true)], 'run-a', 1000)
    expect(found).toEqual({ at: 3100, readerMs: 40 })
    const misses = openMisses({ label: 'largest', route: 'palette', replyMs: (found?.at ?? 0) - 1000, frameMs: 2300, replyBudget: 2000 })
    expect(misses).toEqual(['largest reply 2100 ms (budget 2000)'])
  })

  it('ignores replies for another run, another call, or from before the open', () => {
    expect(readerReply([reply(900, true), reply(1100, true, 'run-b'), reply(1200, true, 'run-a', 'getRecordSteps')], 'run-a', 1000)).toBeNull()
  })

  it('passes a fast successful reply and a frame inside its budget', () => {
    expect(openMisses({ label: 'largest', route: 'palette', replyMs: 1500, frameMs: 1900, replyBudget: 2000, frameBudget: 2000 })).toEqual([])
    expect(openMisses({ label: 'largest', route: 'palette', replyMs: 1500, frameMs: 2100, replyBudget: 2000, frameBudget: 2000 })).toEqual(['largest first full frame 2100 ms (budget 2000)'])
  })

  it('rejects equality with the strict open targets', () => {
    expect(openMisses({ label: 'median', route: 'palette', replyMs: 100, frameMs: 120, replyBudget: 100 })).toEqual(['median reply 100 ms (budget 100)'])
    expect(openMisses({ label: 'largest', route: 'palette', replyMs: 2000, frameMs: 2000, replyBudget: 2000, frameBudget: 2000 })).toEqual([
      'largest reply 2000 ms (budget 2000)',
      'largest first full frame 2000 ms (budget 2000)',
    ])
  })

  it('never lets an open by address satisfy a budget, whatever its time', () => {
    for (const label of ['largest', 'median']) {
      const misses = openMisses({ label, route: 'address', replyMs: 20, frameMs: 50, replyBudget: 2000, frameBudget: 2000 })
      expect(misses).toHaveLength(1)
      expect(misses[0]).toContain('not listed by Ctrl+K')
    }
  })
})

/** Timestamps (ms) whose gaps are the given ones, from 0. */
const stamps = (gaps: readonly number[]): number[] => gaps.reduce<number[]>((t, g) => [...t, (t.at(-1) ?? 0) + g], [0])

describe('record-perf reader heap', () => {
  it('reads the used size of every worker', () => {
    expect(heapUsed([{ result: { usedSize: 4e6, totalSize: 9e6 } }, { result: { usedSize: 6e6 } }])).toBe(10e6)
  })

  it('has no heap when the DevTools reply is an error', () => {
    expect(heapUsed([{ error: { code: -32601, message: 'not found' } }])).toBeNull()
    expect(heapUsed([{ result: { usedSize: 4e6 } }, { error: { code: -32000, message: 'gone' } }])).toBeNull()
  })

  it('has no heap when a reply omits usedSize, is not a record, or no worker answered', () => {
    expect(heapUsed([{ result: {} }])).toBeNull()
    expect(heapUsed([{ result: { usedSize: '4' } }])).toBeNull()
    expect(heapUsed([null])).toBeNull()
    expect(heapUsed([])).toBeNull()
  })

  it('fails the budget as heap unavailable rather than reporting 0 MB', () => {
    expect(heapMisses(heapUsed([{ error: { message: 'x' } }]), 1e9)).toEqual(['reader worker heap unavailable; cannot check the 1,000 MB target'])
    expect(heapMisses(0, 1e9)).toEqual([])
    expect(heapMisses(1e9, 1e9)).toEqual(['reader worker heap 1000.0 MB (budget 1,000 MB)'])
    expect(heapMisses(2e9, 1e9)).toEqual(['reader worker heap 2000.0 MB (budget 1,000 MB)'])
  })
})

describe('record-perf frame gate', () => {
  it('measures 57.6 fps and a 16 ms p95 for 96 gaps of 16 ms and four of 50 ms', () => {
    const t = frameTiming(stamps([...Array<number>(96).fill(16), ...Array<number>(4).fill(50)]), [])
    expect(t.p95).toBe(16)
    expect(t.fps).toBeCloseTo(57.6, 1)
  })

  it('fails a phase whose p95 passes but whose average is under 60 fps', () => {
    const t = frameTiming(stamps([...Array<number>(96).fill(16), ...Array<number>(4).fill(50)]), [])
    const misses = frameMisses('pan', t)
    expect(misses).toHaveLength(1)
    expect(misses[0]).toContain('pan')
    expect(misses[0]).toContain('57.6 fps')
  })

  it('fails a slow p95 and passes a steady 60 fps', () => {
    expect(frameMisses('zoom in', { fps: 61, p95: 17.6 })).toEqual(['zoom in frame p95 17.6 ms (budget 17)'])
    expect(frameMisses('zoom in', frameTiming(stamps(Array<number>(100).fill(1000 / 60)), []))).toEqual([])
  })
})

describe('record-perf paging and step detail', () => {
  const call = (name: string, ok: boolean, ms = 20): Record<string, unknown> => ({ call: name, ok, ms })
  const budgets = { getRecordSteps: 100, getStepDetail: 100 } as const

  it('fails when every paging reply failed, though step detail succeeded', () => {
    const { misses } = apiMisses([call('getRecordSteps', false), call('getRecordSteps', false), call('getStepDetail', true)], budgets, 2533)
    expect(misses).toEqual(['getRecordSteps had no successful reply (2 failed)'])
  })

  it.each([1001, 2533])('requires paging for a run with %i steps', (steps) => {
    const { misses, lines } = apiMisses([call('getStepDetail', true)], budgets, steps)
    expect(misses).toEqual(['getRecordSteps had no successful reply (0 failed)'])
    expect(lines).toContainEqual(['getRecordSteps', 'no successful reply (0 failed)'])
  })

  it.each(['getRecordSteps', 'getStepDetail'])('counts failed %s replies even with a fast success', (name) => {
    const failures = Array.from({ length: 39 }, () => call(name, false))
    const { misses, lines } = apiMisses([...failures, call('getRecordSteps', true), call('getStepDetail', true)], budgets, 2533)
    expect(misses).toEqual([name + ' had 39 failed replies'])
    expect(lines).toContainEqual([name, expect.stringContaining('1 successful, 39 failed, p95 20.0 ms')])
  })

  it('fails when every step detail reply failed, though a paging reply succeeded', () => {
    const { misses } = apiMisses([call('getRecordSteps', true), call('getStepDetail', false), call('getStepDetail', false)], budgets, 2533)
    expect(misses).toEqual(['getStepDetail had no successful reply (2 failed)'])
  })

  it('fails when the step table actions made no step detail call at all', () => {
    expect(apiMisses([call('getRecordSteps', true)], budgets, 2533).misses).toEqual(['getStepDetail had no successful reply (0 failed)'])
  })

  it('lets a first page that held every row skip paging', () => {
    expect(apiMisses([call('getStepDetail', true)], budgets, 1000).misses).toEqual([])
  })

  it.each([undefined, '20', Number.NaN, Infinity, -1])('rejects an invalid duration (%s) for either API', (ms) => {
    const invalid = ['getRecordSteps', 'getStepDetail'].map((name) => ({ call: name, ok: true, ms }))
    const { misses, lines } = apiMisses([...invalid, call('getStepDetail', true)], budgets, 2533)
    expect(misses).toEqual([
      'getRecordSteps had 1 successful reply without a valid duration',
      'getStepDetail had 1 successful reply without a valid duration',
    ])
    expect(lines).toContainEqual(['getRecordSteps', '1 successful, 0 failed, no valid durations'])
    expect(lines).toContainEqual(['getStepDetail', expect.stringContaining('1 without a valid duration, p95 20.0 ms')])
  })

  it('fails a slow p95 over the successful replies', () => {
    const { misses } = apiMisses([call('getStepDetail', true, 150), call('getRecordSteps', true)], budgets, 2533)
    expect(misses).toEqual(['getStepDetail p95 150 ms (budget 100)'])
  })
})

const trackedRun = toRunId('run-a')
const apiCalls = ['getRecordSteps', 'getStepDetail'] as const

function markedPage() {
  let receive: (message: ReplyMessage | EventMessage) => void = () => {}
  const transport = markedTransport({
    send() {},
    onMessage(handler) {
      receive = handler
      return () => {}
    },
  })
  transport.onMessage(() => {})
  let nextId = 0

  function ask(call: (typeof apiCalls)[number], runId = trackedRun) {
    const id = ++nextId
    const params = call === 'getRecordSteps'
      ? { runId, window: null, sessionIds: null, cursor: null, limit: 1 }
      : { runId, stepId: stepId('step-a') }
    transport.send({ id, call, params })
    return {
      fail: () => receive({ id, ok: false, error: { kind: 'internal', why: 'simulated read failure' } }),
      succeed: () => receive({ id, ok: true, result: null, meta: { indexVersion: 1, scanning: false, elapsed: duration(0) } }),
      cancel: () => transport.send({ id, cancel: true }),
    }
  }

  const ctx = { page: { evaluate: async (source: string) => runInNewContext(source, { performance }) } } as unknown as CheckContext
  return { ask, ctx }
}

describe('record-perf reply collection', () => {
  const budgets = { getRecordSteps: 100, getStepDetail: 100 } as const

  afterEach(() => {
    performance.clearMarks()
  })

  it.each(apiCalls)('includes %s failures during playback and later table successes', async (call) => {
    const { ask, ctx } = markedPage()
    const start = await startApiSample(ctx)
    ask('getRecordSteps').succeed()
    ask(call).fail()
    for (let i = 0; i < 40; i += 1) ask('getStepDetail').succeed()

    const sample = await collectApiReplies(ctx, trackedRun, start, 1000)
    expect(sample.misses).toEqual([])
    expect(apiMisses(sample.replies, budgets, 2533).misses).toEqual([`${call} had 1 failed reply`])
  })

  it.each(apiCalls)('waits for a %s failure beyond the 120 ms action delay', async (call) => {
    const { ask, ctx } = markedPage()
    const start = await startApiSample(ctx)
    ask('getRecordSteps').succeed()
    for (let i = 0; i < 39; i += 1) ask('getStepDetail').succeed()
    const late = ask(call)
    const finish = delay(300).then(late.fail)
    await delay(120)
    const sample = await collectApiReplies(ctx, trackedRun, start, 1000)
    await finish

    expect(sample.misses).toEqual([])
    expect(apiMisses(sample.replies, budgets, 2533).misses).toEqual([`${call} had 1 failed reply`])
  })

  it('names both missing measurements and keeps completed replies on timeout', async () => {
    const { ask, ctx } = markedPage()
    const start = await startApiSample(ctx)
    ask('getRecordSteps').succeed()
    ask('getStepDetail').fail()
    for (const call of apiCalls) ask(call)

    const sample = await collectApiReplies(ctx, trackedRun, start, 20)
    expect(sample.replies).toHaveLength(2)
    expect(sample.misses).toEqual([
      'getRecordSteps measurement timed out after 20 ms (1 outstanding)',
      'getStepDetail measurement timed out after 20 ms (1 outstanding)',
    ])
  })

  it('excludes work from before the open or another run, and treats client cancellation as settled', async () => {
    const { ask, ctx } = markedPage()
    const previous = ask('getStepDetail')
    ask('getRecordSteps')
    const start = await startApiSample(ctx)
    previous.fail()
    ask('getStepDetail', toRunId('run-b')).fail()
    ask('getRecordSteps', toRunId('run-b'))
    const cancelled = ask('getStepDetail')
    cancelled.cancel()
    cancelled.fail()
    ask('getStepDetail').succeed()

    const sample = await collectApiReplies(ctx, trackedRun, start, 20)
    expect(sample.misses).toEqual([])
    expect(sample.replies).toMatchObject([{ call: 'getStepDetail', ok: true }])
  })

  it('fails closed when the reply timeline drops part of the sample', async () => {
    const { ask, ctx } = markedPage()
    const start = await startApiSample(ctx)
    ask('getStepDetail').fail()
    performance.clearMarks(CALL_MARK)
    ask('getStepDetail').succeed()

    const sample = await collectApiReplies(ctx, trackedRun, start, 20)
    expect(sample.misses).toEqual(['paging and step-detail measurement incomplete: reply marks were dropped'])
  })
})

describe('record-perf Ctrl+K candidates', () => {
  const row = (runId: string, title: string, steps: number, subAgents = 0) => ({ runId, title, path: '', wallMs: 0, steps, subAgents, turns: 0, waits: 0 })

  it('offers the run itself and every run of its shape: same title start, steps and sub-agents', () => {
    const rows = [row('a', 'Fix the parser', 5), row('b', 'Fix the parser', 5), row('c', 'Fix the parser', 9), row('d', 'Fix the parser', 5, 2), row('e', 'Add a flag', 5)]
    expect(lookalikes(rows, row('a', 'Fix the parser', 5)).map((r) => r.runId)).toEqual(['a', 'b'])
  })

  it('compares the first 60 characters of the title, as the palette query does', () => {
    const long = 'x'.repeat(60)
    const rows = [row('a', `${long} one`, 5), row('b', `${long} two`, 5)]
    expect(lookalikes(rows, rows[0] ?? row('a', '', 0)).map((r) => r.runId)).toEqual(['a', 'b'])
  })

  it('keeps the run itself when the rows do not list it', () => {
    expect(lookalikes([], row('a', 'Fix', 5)).map((r) => r.runId)).toEqual(['a'])
  })
})
