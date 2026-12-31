import { shareSummaryOf } from 'run-share'
import type { ShareSummary } from 'run-share'
import { describe, expect, it } from 'vitest'

import { madeUpRun, STARTED_AT } from '../../../packages/run-share/test/made-up-run.js'
import { durationText as appDuration } from '../../runs/src/lib/time-format.js'
import { dollarsText as appDollars, tokensText as appTokens } from '../../runs/src/lib/usage-format.js'
import { dollarsText, durationText, tokensText } from '../../../packages/run-share/src/page/figures.js'
import { html } from '../../../packages/run-share/src/page/html.js'
import { runPage } from '../../../packages/run-share/src/page/run.js'
import { axisOf, ticksOf } from '../../../packages/run-share/src/page/timeline.js'

const summary = shareSummaryOf(madeUpRun())
const pageOf = (change: Partial<ShareSummary> = {}): string =>
  runPage({ summary: { ...summary, ...change }, expiresAt: new Date('2026-12-20T17:51:00Z'), jsonUrl: 'https://runs.example.com/runs/x' })
/** What a reader sees or hears, without the markup. */
const textOf = (page: string): string =>
  page.replace(/<style>[^]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

it('writes the sample upload', async () => {
  await expect(`${JSON.stringify(summary)}\n`).toMatchFileSnapshot('../fixtures/example-run.json')
})

describe('the page', () => {
  it('says what the run did, what it cost, what was left out and when the link ends', () => {
    const text = textOf(pageOf())
    for (const said of [
      `Claude Code ran for 1h 12m and took ${String(summary.steps.length)} steps`, 'Started Nov 20, 2026, 16:39 UTC',
      'claude-sonnet-5-5, claude-haiku-5-5 and another model', 'Est. $3.05+ (1 unpriced) 6.5M tok', '51m of 1h 12m',
      'Waiting for a person 1m 48s 2 waits', 'Idle 18m 18s', 'Sub-agent 3', 'MCP tool', 'Longest steps', 'What was left out',
      'read on Dec 11, 2026', '1 agent used a model with no known price', 'This link ends Dec 20, 2026, 17:51 UTC',
    ]) expect(text).toContain(said)
  })

  it('runs no script and fetches nothing', () => {
    const page = pageOf()
    expect(page).not.toMatch(/<script|<link|<img|<iframe|\ssrc=|@import|\sstyle=|\son\w+=/i)
    expect(page.match(/url\([^)]*\)/g)).toEqual(['url(#hatch)'])
  })

  it('names its language, its timeline and every column', () => {
    const page = pageOf()
    expect(page).toContain('<html lang="en">')
    expect(page).toContain('<meta name="robots" content="noindex, nofollow">')
    expect(page).toMatch(/<svg role="img" aria-label="Timeline of \d+ steps over 1h 12m\./)
    expect(page.match(/<h1/g)).toHaveLength(1)
    expect(page).not.toMatch(/<th>/)
  })

  it('stays whole for a run with nothing in it, and for one at its limits', () => {
    const empty = pageOf({ wallMs: 0, activeMs: 0, steps: [], lanes: [], waits: [], idleGaps: [], models: [], tokens: { kind: 'unmeasured' }, cost: { kind: 'unmeasured' } })
    expect(textOf(empty)).toContain('This run took no steps.')
    expect(textOf(empty)).toContain('Est. — (unmeasured) tokens not in the log')
    const step = summary.steps[0]
    if (step === undefined) throw new Error('no step')
    const strange = pageOf({ wallMs: 0, steps: [{ ...step, at: 1e11, ms: 1e11 }], waits: [{ at: 1e11, ms: 5 }], idleGaps: [{ at: 0, ms: 1e11 }] })
    const full = pageOf({ steps: Array.from({ length: 20_000 }, (_, i) => ({ ...step, at: i * 200 })) })
    expect(textOf(full)).toContain('The first 500 of 20,000 steps, in order')
    expect(full.length).toBeLessThan(3_000_000)
    for (const page of [empty, strange, full]) expect(page).not.toMatch(/NaN|undefined|Infinity|="-/)
  })

  it('draws a mark for every failed step and every step with no length', () => {
    const [step] = summary.steps
    if (step === undefined) throw new Error('no step')
    const page = pageOf({ steps: [{ ...step, ms: null, failed: true }] })
    expect(page.match(/<g class="t-failed"><rect [^>]*width="0.5"/g)).toHaveLength(1)
    expect(page).not.toMatch(/<rect [^>]*width="0%"/)
  })

  it('says whose steps each timeline row holds, when there is more than one agent', () => {
    const rowsOf = (page: string): string => textOf(/<ul class="rows"[^]*?<\/ul>/.exec(page)?.[0] ?? '')
    expect(rowsOf(pageOf())).toMatch(/^ Main agent +Read 58 .* Sub-agents +Sub-agent 1 29 .* All agents +Failed 7 +Waiting 2 $/)
    const alone = summary.steps.filter((step) => step.lane === 0)
    expect(rowsOf(pageOf({ lanes: [], steps: alone }))).not.toContain('agents')
  })

  it('names the failed steps, and counts the ones it has no room for', () => {
    const failedOf = (page: string): string => textOf(/<section id="failed">[^]*?<\/section>/.exec(page)?.[0] ?? '')
    expect(failedOf(pageOf()).match(/Bash failed/g)).toHaveLength(7)
    expect(pageOf()).toContain('<a href="#failed">')
    const [step] = summary.steps
    if (step === undefined) throw new Error('no step')
    expect(failedOf(pageOf({ steps: Array.from({ length: 13 }, () => ({ ...step, failed: true })) }))).toContain('1 more failed step')
    const none = pageOf({ steps: [step] })
    expect(none).not.toContain('#failed')
    expect(failedOf(none)).toBe('')
  })

  it('escapes what is put in it', () => {
    expect(html`<p title="${'"x"'}">${'<b>&'}</p>`.markup).toBe('<p title="&quot;x&quot;">&lt;b&gt;&amp;</p>')
  })
})

describe('the axis', () => {
  it('folds a long idle gap and keeps time in order', () => {
    const axis = axisOf(1_000, [{ at: 400, ms: 500 }])
    expect([axis.x(0), axis.x(400), axis.x(900), axis.x(1_000)]).toEqual([0, 76.8, 80.8, 100].map((n) => expect.closeTo(n, 5) as number))
    expect(axis.x(99_999)).toBeCloseTo(100, 5)
  })

  it('joins gaps that touch and never folds the whole run', () => {
    expect(axisOf(1_000, [{ at: 100, ms: 300 }, { at: 200, ms: 400 }]).folds).toEqual([{ from: 100, to: 600 }])
    expect(axisOf(1_000, [{ at: 0, ms: 5_000 }]).folds).toEqual([])
    const many = axisOf(100_000, Array.from({ length: 15 }, (_, i) => ({ at: i * 6_500, ms: 5_500 })))
    expect(many.x(100_000)).toBeCloseTo(100, 5)
  })

  it('labels the start, the end and round times that have room and are not inside a fold', () => {
    const axis = axisOf(summary.wallMs, summary.idleGaps)
    const ticks = ticksOf(summary.wallMs, axis)
    expect(ticks.length).toBeGreaterThan(4)
    expect(ticks.at(-1)?.at).toBe(summary.wallMs)
    for (const { at } of ticks) expect(axis.folds.some((fold) => at > fold.from && at < fold.to)).toBe(false)
    for (const [room, shown] of [[8, ticks], [24, ticks.filter((tick) => tick.onPhone)]] as const) {
      expect(shown.length).toBeGreaterThan(2)
      for (const [i, { at }] of shown.entries()) {
        if (i > 0) expect(axis.x(at) - axis.x(shown[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(room)
      }
    }
    expect(ticksOf(0, axisOf(0, []))).toEqual([{ at: 0, onPhone: true }])
    expect(ticksOf(3e11, axisOf(3e11, [])).length).toBeLessThan(12)
  })
})

it('reads figures as the app does', () => {
  for (const n of [0, 0.0001, 0.04, 0.0999, 0.1, 3.2, 1284.6]) expect(dollarsText(n)).toBe(appDollars(n))
  for (const n of [0, 512, 999, 1_000, 9_949, 9_950, 999_499, 999_500, 4_123_456, 1.2e9]) expect(tokensText(n)).toBe(appTokens(n))
  for (const n of [0, 499, 24_000, 96_000, 59_700, 3_599_600, 4_320_000, 7.9e7, 1.3e9]) expect(durationText(n)).toBe(appDuration(n))
  expect(STARTED_AT).toBe(summary.startedAt)
})
