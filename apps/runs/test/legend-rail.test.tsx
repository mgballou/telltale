// @vitest-environment jsdom
// The legend rail, the Checkbox and the run tooltip in jsdom. The real check is
// `node scripts/app-check.mjs rail` against the built Windows app.

import { dollars, duration, instant, PRICES_VERSION } from 'agent-logs'
import type { CostEstimate } from 'agent-logs'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LegendRail, SIZE_SAMPLES, railItemsOf, rangeLabelOf, swatchColorOf } from '../src/components/legend-rail'
import type { LegendRailProps } from '../src/components/legend-rail'
import { Checkbox } from '../src/components/primitives/checkbox'
import { Tooltip, TooltipCard, placeTooltip, wallText } from '../src/components/primitives/tooltip'
import { runTooltipOf, useRunTooltip } from '../src/galaxy/run-tooltip'
import type { IndexRow, IndexView, ReaderClient, Reply, ReplyMeta } from '../src/reader/api'
import { IndexScreen } from '../src/routes/index-screen'
import { galaxy, project, row, runsOf, viewOf } from './galaxy-fixtures'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const priced = (d: number): CostEstimate => ({ kind: 'priced', dollars: dollars(d), priceTableVersion: PRICES_VERSION })
const partial = (d: number, priced: number, total: number): CostEstimate => ({
  kind: 'unpriced',
  priceTableVersion: PRICES_VERSION,
  unpricedModels: ['gemini-4-argon'],
  why: 'no price',
  partialDollars: dollars(d),
  pricedRunCount: priced,
  totalRunCount: total,
})
const unmeasured: CostEstimate = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'no usage' }

const noop = (): void => undefined

function rail(more: Partial<LegendRailProps> = {}) {
  const props: LegendRailProps = {
    rangeLabel: '30 DAYS',
    visibleCost: priced(1284.6),
    visibleTokens: 412_600_000,
    modelBuckets: [
      { model: 'claude-opus', color: swatchColorOf('claude-opus'), count: 386 },
      { model: 'gpt-6-luna', color: swatchColorOf('gpt-6-luna'), count: 301 },
    ],
    sourceGroups: [
      { label: 'dana-mbp', enabled: true, runCount: 402 },
      { label: 'raj-desktop', enabled: false, runCount: 89 },
    ],
    onToggleSource: noop,
    ...more,
  }
  return render(<LegendRail {...props} />)
}

const text = (id: string): string => screen.getByTestId(id).textContent

describe('LegendRail', () => {
  it('leads with est. $ for the range, then tokens, models, the size key and sources', () => {
    rail()
    expect(text('rail-usage')).toContain('EST. $ · 30 DAYS')
    expect(text('rail-cost')).toBe('$1,284.60')
    expect(screen.queryByTestId('rail-cost-note')).toBeNull()
    expect(text('rail-tokens')).toBe('412.6M tok')
    const models = screen.getAllByTestId('rail-model').map((li) => li.textContent)
    expect(models).toEqual(['claude-opus386', 'gpt-6-luna301'])
    const sizes = screen.getAllByTestId('rail-size-sample').map((s) => s.textContent)
    expect(sizes).toEqual(['10K', '100K', '1M', '10M'])
    const sources = screen.getAllByTestId('rail-source')
    expect(sources.map((s) => [s.textContent, s.dataset['enabled']])).toEqual([
      ['dana-mbp402', 'true'],
      ['raj-desktop89', 'false'],
    ])
    // Sources have no colored dot: the only swatches on the rail are the model rows'.
    expect(document.querySelectorAll('[data-slot="swatch"]')).toHaveLength(2)
    expect(screen.getByTestId('rail-sources').querySelector('[data-slot="swatch"]')).toBeNull()
  })

  it('paints each family in its own swatch token, the one the dots use', () => {
    rail()
    const swatches = [...document.querySelectorAll<HTMLElement>('[data-slot="swatch"]')].map((s) => s.style.backgroundColor)
    expect(swatches).toEqual(['var(--rx-model-opus)', 'var(--rx-model-luna)'])
    expect(swatchColorOf('gpt-4o')).toBe('var(--rx-model-other)')
  })

  it('reads a partial sum as $X+ with the unpriced count beside it', () => {
    rail({ visibleCost: partial(41.2, 7, 10) })
    expect(text('rail-cost')).toBe('$41.20+')
    expect(text('rail-cost-note')).toBe('(3 unpriced)')
  })

  it('reads est. — with no price at all, and promotes tokens', () => {
    rail({ visibleCost: unmeasured })
    expect(text('rail-cost')).toBe('Est. —')
    expect(text('rail-cost-note')).toBe('(unmeasured)')
    expect(screen.getByTestId('rail-tokens').className).toContain('text-rx-fg')
  })

  it('shows Loading as a bare —', () => {
    rail({ loading: true, modelBuckets: [], sourceGroups: [] })
    expect(text('rail-cost')).toBe('—')
    expect(text('rail-tokens')).toBe('—')
  })

  it('reads $0.00 and 0 tok when nothing is visible', () => {
    rail({ visibleCost: unmeasured, visibleTokens: 0, modelBuckets: [] })
    expect(text('rail-cost')).toBe('$0.00')
    expect(text('rail-tokens')).toBe('0 tok')
  })

  it('toggles a source by its box, its label or Space', async () => {
    const calls: [string, boolean][] = []
    function Host() {
      const [on, setOn] = useState(true)
      return (
        <LegendRail
          rangeLabel="7 DAYS"
          visibleCost={priced(1)}
          visibleTokens={1}
          modelBuckets={[]}
          sourceGroups={[{ label: 'ci-vm-02', enabled: on, runCount: 0 }]}
          onToggleSource={(label, enabled) => {
            calls.push([label, enabled])
            setOn(enabled)
          }}
        />
      )
    }
    const user = userEvent.setup()
    render(<Host />)
    await user.click(screen.getByRole('checkbox', { name: 'ci-vm-02' }))
    await user.click(screen.getByText('ci-vm-02'))
    screen.getByRole('checkbox').focus()
    await user.keyboard(' ')
    expect(calls).toEqual([
      ['ci-vm-02', false],
      ['ci-vm-02', true],
      ['ci-vm-02', false],
    ])
  })

  it('marks a label whose folders all fail with a red !', () => {
    rail({ sourceGroups: [{ label: 'team-export', enabled: true, runCount: 3, hasError: true }] })
    expect(screen.getByTestId('rail-source').querySelector('[data-slot="error"]')?.textContent).toBe('!')
  })

  it('has no plan reading and no percent anywhere', () => {
    rail({ visibleCost: partial(41.2, 7, 10) })
    expect(document.body.textContent).not.toMatch(/plan|%/i)
  })

  it('sizes the key dots by the galaxy formula', () => {
    expect(SIZE_SAMPLES.map((s) => s.diameterPx)).toEqual([3.5, 7.2, 10.9, 14.6])
  })

  it('names each range', () => {
    expect((['24h', '7d', '30d', 'all'] as const).map(rangeLabelOf)).toEqual(['24 HOURS', '7 DAYS', '30 DAYS', 'ALL TIME'])
  })
})

describe('railItemsOf', () => {
  it('takes families, counts and labels from the reply, and the boxes from what is unchecked', () => {
    const view: IndexView = {
      ...viewOf([], ['dana-mbp', 'ci-vm-02']),
      modelBuckets: [
        { family: 'claude-sonnet', models: ['claude-sonnet-5'], runCount: 4, sharePercent: 80 },
        { family: 'gpt-4o', models: ['gpt-4o'], runCount: 1, sharePercent: 20 },
      ],
    }
    const items = railItemsOf(view, new Set(['ci-vm-02']))
    expect(items.models).toEqual([
      { model: 'claude-sonnet', color: 'var(--rx-model-sonnet)', count: 4 },
      { model: 'gpt-4o', color: 'var(--rx-model-other)', count: 1 },
    ])
    expect(items.sources.map((s) => [s.label, s.enabled, s.hasError])).toEqual([
      ['dana-mbp', true, false],
      ['ci-vm-02', false, false],
    ])
  })
})

describe('Checkbox', () => {
  it('dims an unchecked row and shows a zero count dim', () => {
    render(<Checkbox id="a" checked={false} label="raj-desktop" trailingCount={0} onCheckedChange={noop} />)
    const label = document.querySelector<HTMLElement>('[data-slot="checkbox-row"]')
    expect(label?.className).toContain('text-rx-dim')
    expect(document.querySelector('[data-slot="checkbox-count"]')?.className).toContain('text-rx-dim')
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false')
  })

  it('reads mixed when indeterminate, and a disabled box does not toggle', async () => {
    const changes: boolean[] = []
    const { rerender } = render(<Checkbox id="b" checked={false} indeterminate label="all" onCheckedChange={(c) => changes.push(c)} />)
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('mixed')
    rerender(<Checkbox id="b" checked disabled label="Keep a copy in app storage" description="Copies logs into the app's folder" onCheckedChange={(c) => changes.push(c)} />)
    await userEvent.click(screen.getByRole('checkbox'))
    expect(changes).toEqual([])
    expect(screen.getByRole('checkbox').getAttribute('aria-disabled')).toBe('true')
    expect(document.querySelector('[data-slot="checkbox-description"]')?.textContent).toBe("Copies logs into the app's folder")
  })
})

describe('placeTooltip', () => {
  const view = { width: 1200, height: 800 }
  const size = { width: 300, height: 50 }

  it('sits 14 px right of and below the anchor', () => {
    expect(placeTooltip({ x: 100, y: 100 }, size, view)).toEqual({ x: 114, y: 114 })
  })

  it('flips left at the right edge and up at the bottom edge, never covering the anchor', () => {
    expect(placeTooltip({ x: 1190, y: 790 }, size, view)).toEqual({ x: 1190 - 14 - 300, y: 790 - 14 - 50 })
  })

  it('stays inside the window at the top and left edges', () => {
    expect(placeTooltip({ x: 0, y: 0 }, size, view)).toEqual({ x: 14, y: 14 })
    expect(placeTooltip({ x: -40, y: -40 }, size, view)).toEqual({ x: 4, y: 4 })
  })

  it('clamps a card too big for either side', () => {
    const p = placeTooltip({ x: 150, y: 30 }, { width: 290, height: 50 }, { width: 300, height: 100 })
    expect(p.x).toBe(4)
    expect(p.y + 50).toBeLessThanOrEqual(96)
    expect(p.y).toBeGreaterThanOrEqual(4)
  })

  it('clamps inside the window on both sides without flipping left when flipX is false', () => {
    expect(placeTooltip({ x: 1150, y: 60 }, { width: 180, height: 28 }, { width: 1280, height: 800 }, 14, 4, false)).toEqual({
      x: 1280 - 4 - 180,
      y: 74,
    })
    expect(placeTooltip({ x: -10, y: 60 }, { width: 180, height: 28 }, { width: 1280, height: 800 }, 14, 4, false)).toEqual({
      x: 4,
      y: 74,
    })
    expect(placeTooltip({ x: 20, y: 60 }, { width: 180, height: 28 }, { width: 1280, height: 800 }, 14, 4, false)).toEqual({
      x: 20,
      y: 74,
    })
  })
})

const RUN: IndexRow = row(1, {
  title: 'Add retry to webhook sender',
  projectName: 'billing-api',
  primaryModel: 'claude-opus-5',
  startedAt: instant(Date.parse('2026-11-20T15:00:00')),
  wallDuration: duration((60 + 12) * 60_000),
  subAgentCount: 3,
  sourceLabel: 'dana-mbp',
  tokensTotal: 4_100_000,
  costEstimate: priced(3.2),
})

describe('the run tooltip', () => {
  it('leads line 1 with est. $ then tokens; line 2 is title, project, model, date, wall, sub-agents, source', () => {
    render(<TooltipCard content={runTooltipOf(RUN)} />)
    expect(document.querySelector('[data-slot="tooltip-line-1"]')?.textContent).toBe('Est. $3.20 4.1M tok')
    expect(document.querySelector('[data-slot="tooltip-line-2"]')?.textContent.replace(/\u00a0/g, ' ')).toBe('Add retry to webhook sender · billing-api · claude-opus-5 · Nov 20 · 1h 12m · 3 sub-agents · dana-mbp')
    expect(document.querySelector('[data-slot="tooltip-cost"]')?.className).toContain('text-[14px]')
    // Short parts never break inside, and a wrapped line never starts with the dot.
    expect(document.querySelector('[data-part="sub-agents"]')?.className).toContain('whitespace-nowrap')
    expect(document.querySelector('[data-part="title"]')?.className ?? '').not.toContain('whitespace-nowrap')
  })

  it('allows the long unpriced reason to wrap while keeping the amount and tokens together', () => {
    const why = 'codex-auto-review is a Codex internal model with no public API price.'
    const costEstimate = { kind: 'unpriced' as const, unpricedModels: ['codex-auto-review'], why, priceTableVersion: RUN.costEstimate.priceTableVersion }
    render(<TooltipCard content={runTooltipOf({ ...RUN, costEstimate })} />)
    const line = document.querySelector('[data-slot="tooltip-line-1"]')
    expect(line?.textContent).toBe(`Est. — (${why}) 4.1M tok`)
    expect(line?.classList.contains('whitespace-nowrap')).toBe(false)
    expect(line?.querySelector('[data-slot="tooltip-tokens"]')?.classList.contains('whitespace-nowrap')).toBe(true)
    const amount = line?.querySelector('[data-slot="tooltip-cost"]')?.firstElementChild
    expect(amount?.textContent).toBe('Est. —')
    expect(amount?.classList.contains('whitespace-nowrap')).toBe(true)
  })

  it('reads a partial and an unmeasured cost as the one formatter does', () => {
    const { rerender } = render(<TooltipCard content={runTooltipOf({ ...RUN, costEstimate: partial(41.2, 7, 10) })} />)
    expect(document.querySelector('[data-slot="tooltip-line-1"]')?.textContent).toBe('Est. $41.20+ (3 unpriced) 4.1M tok')
    rerender(<TooltipCard content={runTooltipOf({ ...RUN, costEstimate: unmeasured, tokensTotal: 840_000 })} />)
    expect(document.querySelector('[data-slot="tooltip-line-1"]')?.textContent).toBe('Est. — (unmeasured) 840K tok')
    rerender(<TooltipCard content="No price for gemini-4-argon yet" />)
    expect(document.querySelector('[data-slot="tooltip"]')?.textContent).toBe('No price for gemini-4-argon yet')
    expect(document.body.textContent).not.toMatch(/plan|%/i)
  })

  it('writes wall time as h and m, m, or s', () => {
    expect([wallText(duration(72 * 60_000)), wallText(duration(14 * 60_000 + 20_000)), wallText(duration(42_000))]).toEqual(['1h 12m', '14m', '42s'])
  })

  it('floats in a portal, out of the pointer\'s way, only while open', () => {
    const { rerender } = render(<Tooltip open anchor={{ x: 100, y: 100 }} content={runTooltipOf(RUN)} />)
    const tip = screen.getByRole('tooltip', { hidden: true })
    expect(tip.parentElement).toBe(document.body)
    expect(tip.className).toContain('pointer-events-none')
    expect(tip.style.visibility).toBe('visible')
    expect([tip.style.left, tip.style.top]).toEqual(['114px', '114px'])
    rerender(<Tooltip open={false} anchor={{ x: 100, y: 100 }} content={runTooltipOf(RUN)} />)
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })
})

describe('useRunTooltip', () => {
  let hover: ((run: IndexRow | null, at: { x: number; y: number } | null) => void) | null = null
  function Host() {
    const t = useRunTooltip()
    hover = t.onHoverRun
    return t.tooltip
  }
  const tick = (): Promise<void> =>
    act(
      () =>
        new Promise<void>((done) => {
          queueMicrotask(done)
        }),
    )
  const move = (x: number, y: number, buttons = 0): void => {
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y, buttons }))
  }

  beforeEach(() => {
    hover = null
  })

  it('shows at the pointer on hover, hides on a wheel and on Esc, and comes back on the next move', async () => {
    const marks = vi.spyOn(performance, 'mark')
    render(<Host />)
    move(200, 150)
    act(() => hover?.(RUN, { x: 198, y: 149 }))
    await tick()
    const tip = screen.getByRole('tooltip', { hidden: true })
    expect([tip.style.left, tip.style.top]).toEqual(['214px', '164px'])
    expect(marks).toHaveBeenCalledWith('runs:run-tooltip', { detail: { runId: RUN.runId } })

    fireEvent.wheel(window)
    await tick()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
    // A zoom that slides another dot under the pointer does not show it until the pointer moves.
    act(() => hover?.({ ...RUN, runId: row(2).runId }, { x: 200, y: 150 }))
    await tick()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
    move(205, 150)
    await tick()
    expect(screen.getByRole('tooltip', { hidden: true }).style.left).toBe('219px')

    fireEvent.keyDown(window, { key: 'Escape' })
    await tick()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
    // Mid-drag it stays hidden; the scene drops the hover once the drag moves.
    move(220, 150, 1)
    await tick()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
    act(() => hover?.(null, null))
    move(221, 150)
    await tick()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })
})

/** A reader client that answers getIndexView with one view. */
function fakeClient(view: IndexView): ReaderClient {
  const reply = <T,>(value: T): Promise<Reply<T>> => Promise.resolve({ ok: true, value, meta: { indexVersion: 1, scanning: false, elapsed: 1 } as ReplyMeta })
  return {
    getIndexView: () => reply(view),
    getScanStatus: () => reply(null),
    subscribe: () => noop,
  } as unknown as ReaderClient
}

describe('IndexScreen rail', () => {
  beforeEach(() => {
    // A 2D context that draws nothing: the rail is under test here, not the field.
    const blank: Record<string, unknown> = { measureText: () => ({ width: 10 }) }
    const ctx = new Proxy(blank, {
      get: (target, key) => (typeof key === 'string' && key in target ? target[key] : noop),
      set: () => true,
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as unknown as CanvasRenderingContext2D)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {
          // Nothing resizes here.
        }
        disconnect(): void {
          // Nothing to let go of.
        }
      },
    )
  })

  it('fills the rail from getIndexView, and a toggle moves only its box', async () => {
    const runs = runsOf(5).map((r, i) => (i === 0 ? { ...r, row: { ...r.row, primaryModel: 'gpt-5.2-codex' } } : r))
    const view: IndexView = {
      ...viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 5), runs)], ['dana-mbp', 'ci-vm-02']),
      visibleCostEstimate: partial(2.1, 4, 5),
      visibleTokens: 4_200_000,
      modelBuckets: [
        { family: 'claude-opus', models: ['claude-opus-5'], runCount: 4, sharePercent: 80 },
        { family: 'gpt-5.2-codex', models: ['gpt-5.2-codex'], runCount: 1, sharePercent: 20 },
      ],
    }
    render(<IndexScreen client={fakeClient(view)} range="7d" onOpenSources={noop} />)
    expect(text('rail-cost')).toBe('—')
    await act(
      () =>
        new Promise<void>((done) => {
          queueMicrotask(done)
        }),
    )
    expect(text('rail-usage')).toContain('EST. $ · 7 DAYS')
    expect(text('rail-cost')).toBe('$2.10+')
    expect(text('rail-cost-note')).toBe('(1 unpriced)')
    expect(text('rail-tokens')).toBe('4.2M tok')
    expect(screen.getAllByTestId('rail-model').map((m) => m.textContent)).toEqual(['claude-opus4', 'gpt-5.2-codex1'])
    await userEvent.click(screen.getByRole('checkbox', { name: 'ci-vm-02' }))
    expect(screen.getAllByTestId('rail-source').map((s) => s.dataset['enabled'])).toEqual(['true', 'false'])
    expect(screen.getByTestId('index-rail').getAttribute('aria-label')).toBe('Run filters and legend')
    expect(screen.getByTestId('screen-index').textContent).not.toMatch(/plan|%/i)
  })
})
