// @vitest-environment jsdom
// The playback controls in jsdom, over a real controller. Every run here is made up.

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RecordController } from '../src/record/controller'
import { PlaybackControls } from '../src/record/playback-controls'
import type { PlaybackControlsProps } from '../src/record/playback-controls'
import { squeezedAxis, uOf } from '../src/river/axis'
import { PLOT_INSET_PX } from '../src/river/model'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 20, 9, 0)
const at = (m: number): number => T0 + m * MIN
const WALL = 72 * MIN
const AXIS = squeezedAxis(T0, T0 + WALL, [{ startedAt: at(20), endedAt: at(40) }], 1000)
const STEPS = [1, 10, 19, 41, 70].map((m, i) => ({ id: `s${String(i + 1)}`, sequenceIndex: i + 1, startedAt: at(m), category: 'Edit' as const, tokens: 100 }))
const TURNS = [0, 15, 41].map((m, i) => ({ id: `t${String(i)}`, startedAt: at(m), previewText: `made-up ask ${String(i)}` }))
const DATA = { start: T0, end: T0 + WALL, mode: 'short' as const, steps: STEPS, waits: [], idleGaps: [{ id: 'g', startedAt: at(20), endedAt: at(40), includesWait: false }] }

const WIDTH = 500

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {
        // Sizes are fixed.
      }
      disconnect(): void {
        // Nothing held.
      }
    },
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: WIDTH, bottom: 20, width: WIDTH, height: 20, x: 0, y: 0, toJSON: () => ({}) })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  HTMLElement.prototype.setPointerCapture = () => undefined
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.releasePointerCapture = () => undefined
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function shown(props: Partial<PlaybackControlsProps> = {}): RecordController {
  const controller = new RecordController()
  controller.setAxis(AXIS, props.mode ?? 'short')
  controller.setSteps(STEPS)
  render(<PlaybackControls controller={controller} mode="short" startedAt={T0} wallDuration={WALL} stepCount={STEPS.length} turns={TURNS} data={DATA} {...props} />)
  return controller
}

const slider = (): HTMLElement => screen.getByRole('slider', { name: 'Playhead' })
const point = (el: HTMLElement, type: string, x: number): void => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 5, button: 0 })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  act(() => {
    el.dispatchEvent(event)
  })
}

describe('the short run’s controls', () => {
  it('offers play, the speed, a slider over the run and the time read out', () => {
    shown()
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Speed 1×' })).toBeTruthy()
    expect(slider().getAttribute('aria-valuemin')).toBe('0')
    expect(slider().getAttribute('aria-valuemax')).toBe(String(WALL))
    expect(slider().getAttribute('aria-valuenow')).toBe('0')
    expect(screen.getByTestId('playback-readout').textContent).toBe('00:00 / 01:12')
  })

  it('turns Play into Pause and steps the speed round', () => {
    const c = shown()
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    expect(c.playing).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(c.playing).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Speed 1×' }))
    expect(screen.getByRole('button', { name: 'Speed 2×' }).textContent).toBe('2×')
  })

  it('puts the playhead where the slider is pressed or dragged, and reads out that time', () => {
    const c = shown()
    const u = uOf(AXIS, at(41))
    point(slider(), 'pointerdown', u * WIDTH)
    expect(c.playhead?.time).toBeCloseTo(at(41), -3)
    expect(c.selection?.id).toBe('s4')
    expect(screen.getByTestId('playback-readout').textContent).toBe('00:41 / 01:12')
    expect(Number(slider().getAttribute('aria-valuenow'))).toBeCloseTo(41 * MIN, -3)
    point(slider(), 'pointermove', uOf(AXIS, at(70)) * WIDTH)
    point(slider(), 'pointerup', uOf(AXIS, at(70)) * WIDTH)
    expect(c.selection?.id).toBe('s5')
    expect(screen.getByTestId('playback-thumb').style.left).toBe(`${String((c.playhead?.u ?? 0) * 100)}%`)
  })

  it('steps with Left and Right, jumps with Home and End and plays with Space', () => {
    const c = shown()
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    expect(c.selection?.id).toBe('s2')
    fireEvent.keyDown(slider(), { key: 'End' })
    expect(c.playhead?.u).toBe(1)
    fireEvent.keyDown(slider(), { key: 'Home' })
    expect(c.playhead?.u).toBe(0)
    fireEvent.keyDown(slider(), { key: ' ' })
    expect(c.playing).toBe(true)
  })

  it('is off for a run with no steps', () => {
    shown({ stepCount: 0 })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Play' }).disabled).toBe(true)
    expect(slider().getAttribute('aria-disabled')).toBe('true')
  })
})

describe('the long run’s controls', () => {
  it('draws one tick per turn on the slider, the legend beside the chip, and the map', () => {
    const c = shown({ mode: 'long', grouping: true })
    expect(screen.queryByRole('button', { name: /sub-agents/ })).toBeNull()
    act(() => {
      c.setGrouped(true)
    })
    fireEvent.click(screen.getByRole('button', { name: 'sub-agents grouped by hour · click to expand' }))
    expect(c.fold.all).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'sub-agents expanded · click to group by hour' }))
    expect(c.fold.all).toBe(false)
    expect(screen.getAllByTestId('turn-tick')).toHaveLength(TURNS.length)
    expect(screen.getAllByTestId('turn-tick')[2]?.style.left).toBe(`${String(uOf(AXIS, at(41)) * 100)}%`)
    expect(screen.getAllByTestId('turn-tick')[2]?.getAttribute('title')).toBe('made-up ask 2')
    expect(screen.getByText('your turns')).toBeTruthy()
    expect(within(screen.getByRole('list', { name: 'River legend' })).getAllByRole('listitem')).toHaveLength(6)
    expect(screen.getByTestId('minimap')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
  })

  it('puts the turn ticks, the map and its dates on the river’s own x range', () => {
    shown({ mode: 'long' })
    const inset = `${String(PLOT_INSET_PX)}px`
    for (const id of ['playback-slider', 'minimap', 'minimap-dates']) expect(screen.getByTestId(id).style.marginInline).toBe(inset)
    // The words sit above the track, so they take none of its width.
    expect(screen.getByText('your turns').parentElement).toBe(screen.getByTestId('playback-slider').parentElement)
    expect(screen.getByTestId('playback-slider').parentElement?.className).toContain('flex-col')
  })

  it('shows the river’s view as the brush, and dragging the brush moves the view', () => {
    const c = shown({ mode: 'long' })
    act(() => {
      c.setView({ startU: 0.2, endU: 0.4 }, 'river')
    })
    const brush = screen.getByTestId('minimap-brush')
    expect(brush.style.left).toBe('20%')
    expect(Number.parseFloat(brush.style.width)).toBeCloseTo(20)
    const map = screen.getByTestId('minimap')
    // Press inside the brush and drag it 100 px of 500 to the right.
    point(map, 'pointerdown', 150)
    point(map, 'pointermove', 250)
    point(map, 'pointerup', 250)
    expect(c.view.startU).toBeCloseTo(0.4)
    expect(c.view.endU).toBeCloseTo(0.6)
    // A press outside the brush centers it there.
    point(map, 'pointerdown', 50)
    point(map, 'pointerup', 50)
    expect(c.view.startU).toBeCloseTo(0)
    expect(c.view.endU).toBeCloseTo(0.2)
  })

  it('resizes the view from the brush’s edge', () => {
    const c = shown({ mode: 'long' })
    act(() => {
      c.setView({ startU: 0.2, endU: 0.4 }, 'river')
    })
    const map = screen.getByTestId('minimap')
    point(map, 'pointerdown', 200)
    point(map, 'pointermove', 300)
    point(map, 'pointerup', 300)
    expect(c.view.startU).toBeCloseTo(0.2)
    expect(c.view.endU).toBeCloseTo(0.6)
  })
})
