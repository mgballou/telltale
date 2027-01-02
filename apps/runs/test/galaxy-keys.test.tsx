// @vitest-environment jsdom
// The galaxy by keyboard: arrows, Enter and Esc, what the live region says, and reduced motion, on a
// fake 2D context and a hand-run clock. The real check is `node scripts/app-check.mjs keyboard`.

import { act, cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GalaxyField, KEYS_HINT, SAY_AFTER_MS } from '../src/galaxy/galaxy-field'
import { useRunTooltip } from '../src/galaxy/run-tooltip'
import { nextStop } from '../src/galaxy/travel'
import type { Arrow, Stop } from '../src/galaxy/travel'
import type { IndexView } from '../src/reader/api'
import { galaxy, project, row, runsOf, viewOf } from './galaxy-fixtures'

const W = 1000
const H = 600
let rafQueue = new Map<number, FrameRequestCallback>()
let nextRaf = 1
let clock = 1000

/** Runs frames until nothing asks for one; each frame is 16 ms on the shared clock. */
function runFrames(limit = 60): number {
  let ran = 0
  for (let i = 0; i < limit && rafQueue.size > 0; i += 1) {
    const due = [...rafQueue.values()]
    rafQueue = new Map()
    clock += 16
    for (const callback of due) callback(clock)
    ran += 1
  }
  return ran
}

const noDraw = (): undefined => undefined

function fakeContext(): CanvasRenderingContext2D {
  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    setTransform: noDraw,
    clearRect: noDraw,
    fillRect: noDraw,
    beginPath: noDraw,
    moveTo: noDraw,
    lineTo: noDraw,
    arc: noDraw,
    stroke: noDraw,
    fill: noDraw,
    roundRect: noDraw,
    setLineDash: noDraw,
    fillText: noDraw,
    measureText: (text: string) => ({ width: text.length * 7 }),
  }
  return ctx as unknown as CanvasRenderingContext2D
}

function sizeCanvas(canvas: HTMLCanvasElement): void {
  Object.defineProperty(canvas, 'clientWidth', { get: () => W })
  Object.defineProperty(canvas, 'clientHeight', { get: () => H })
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: W, bottom: H, width: W, height: H, x: 0, y: 0, toJSON: () => ({}) })
  canvas.setPointerCapture = noDraw
  canvas.hasPointerCapture = () => false
  canvas.releasePointerCapture = noDraw
}

function pointer(canvas: HTMLCanvasElement, type: string, x: number, y: number, more: Record<string, number> = {}): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
  Object.defineProperty(event, 'offsetX', { value: x })
  Object.defineProperty(event, 'offsetY', { value: y })
  for (const [k, v] of Object.entries(more)) Object.defineProperty(event, k, { value: v })
  canvas.dispatchEvent(event)
}

beforeEach(() => {
  rafQueue = new Map()
  nextRaf = 1
  clock = 1000
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextRaf++
    rafQueue.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id)
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {
        // Sizes are fixed in these tests; nothing resizes.
      }
      unobserve(): void {
        // Nothing to let go of.
      }
      disconnect(): void {
        // Nothing to let go of.
      }
    },
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeContext())
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  document.body.innerHTML = ''
})


const META = { range: '30d', indexVersion: 1, scanning: false }
const ARROWS: readonly Arrow[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']

/** Sunflower layout, as a galaxy lays its runs out. */
const spiral = (n: number): Stop[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(i), x: 7 * Math.sqrt(i) * Math.cos(i * 2.399963), y: 7 * Math.sqrt(i) * Math.sin(i * 2.399963) }))

describe('nextStop', () => {
  const cross: readonly Stop[] = [
    { id: 'center', x: 0, y: 0 },
    { id: 'right', x: 100, y: 10 },
    { id: 'above right', x: 60, y: -90 },
    { id: 'left', x: -300, y: 0 },
  ]

  it('goes to the nearest one the arrow points at, not the nearest of all', () => {
    expect(nextStop(cross, 0, 'ArrowRight')).toBe(1)
    expect(nextStop(cross, 0, 'ArrowUp')).toBe(2)
    expect(nextStop(cross, 0, 'ArrowLeft')).toBe(3)
  })

  it('takes one off to the side when none is ahead, and stops at the edge', () => {
    expect(nextStop(cross, 3, 'ArrowUp')).toBe(2)
    expect(nextStop(cross, 3, 'ArrowLeft')).toBeNull()
  })

  it.each([2, 8, 60, 412])('reaches every one of %i runs from the first', (n) => {
    const stops = spiral(n)
    const seen = new Set([0])
    const queue = [0]
    for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
      for (const arrow of ARROWS) {
        const to = nextStop(stops, at, arrow)
        if (to === null || seen.has(to)) continue
        seen.add(to)
        queue.push(to)
      }
    }
    expect(seen.size).toBe(n)
  })
})

/** Three projects in a row: `mid` at the middle, `left` and `right` 400 either side. */
const threeProjects = (): IndexView =>
  viewOf([
    galaxy(project('/p/mid', 'mid', 0, 0, 40), runsOf(40)),
    galaxy(project('/p/right', 'right', 400, 0, 5), runsOf(5, 1000)),
    galaxy(project('/p/left', 'left', -400, 0, 5), runsOf(5, 2000)),
  ])

interface FieldState {
  readonly cursor: string | null
  readonly hovered: string | null
  readonly camera: { readonly x: number }
}

const state = (): FieldState => JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as FieldState
const tip = (): HTMLElement | null => screen.queryByRole('tooltip', { hidden: true })
const said = (): string => screen.getByTestId('galaxy-said').textContent

function canvasOf(): HTMLCanvasElement {
  const canvas = screen.getByTestId('galaxy-canvas')
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('no canvas')
  return canvas
}

const settle = (frames?: number): Promise<void> =>
  act(async () => {
    runFrames(frames)
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
  })

/** Presses a key on the canvas; true when the canvas took it. */
async function press(name: string, more: KeyboardEventInit = {}): Promise<boolean> {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...more })
  act(() => {
    canvasOf().dispatchEvent(event)
  })
  await settle()
  return event.defaultPrevented
}

const opened: string[] = []

function Field({ mode, view, startAt = null }: { readonly mode: 'index' | 'project'; readonly view: IndexView; readonly startAt?: string | null }) {
  const { onHoverRun, tooltip } = useRunTooltip()
  return (
    <>
      <GalaxyField
        mode={mode}
        view={view}
        meta={META}
        fitKey="30d"
        ariaLabel="field"
        hint="scroll to zoom"
        startAt={startAt}
        onHoverRun={onHoverRun}
        onSnapProject={(p) => opened.push(p.id)}
        onClickRun={(run) => opened.push(run.runId)}
      />
      {tooltip}
    </>
  )
}

/** Draws the field, and gives its canvas focus as Tab does. */
async function open(mode: 'index' | 'project', view: IndexView, startAt: string | null = null) {
  opened.length = 0
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
  const drawn = render(<Field mode={mode} view={view} startAt={startAt} />)
  await settle()
  const canvas = canvasOf()
  sizeCanvas(canvas)
  // jsdom does not say which focus came from a key.
  const matches = canvas.matches.bind(canvas)
  vi.spyOn(canvas, 'matches').mockImplementation((selector: string) => selector === ':focus-visible' || matches(selector))
  act(() => {
    canvas.focus()
  })
  await settle()
  return drawn
}

describe('the Index by keyboard', () => {
  it('is one Tab stop, and starts on the project F would pick', async () => {
    await open('index', threeProjects())
    expect(document.activeElement).toBe(canvasOf())
    expect(state().cursor).toBe('/p/mid')
    expect(screen.getByTestId('galaxy-keys-hint').textContent.replace(/\u00a0/g, ' ')).toBe(KEYS_HINT.index)
    expect(await press('Tab')).toBe(false)
    expect(within(screen.getByTestId('galaxy-list')).getAllByRole('button').every((b) => b.tabIndex === -1)).toBe(true)
  })

  it('moves by place, stops at the edge, and opens with Enter', async () => {
    await open('index', threeProjects())
    expect(await press('ArrowRight')).toBe(true)
    expect(state().cursor).toBe('/p/right')
    await press('ArrowRight')
    expect(state().cursor).toBe('/p/right')
    await press('ArrowLeft')
    await press('ArrowLeft')
    expect(state().cursor).toBe('/p/left')
    expect(await press('Enter')).toBe(true)
    expect(opened).toEqual(['/p/left'])
    expect(state().camera.x).toBe(-400)
  })

  it('does not open on a held Enter, or take an arrow with a modifier', async () => {
    await open('index', threeProjects())
    expect(await press('Enter', { repeat: true })).toBe(false)
    expect(await press('ArrowRight', { altKey: true })).toBe(false)
    expect(opened).toEqual([])
    expect(state().cursor).toBe('/p/mid')
  })

  it('comes back to the project it is told to start at', async () => {
    await open('index', threeProjects(), '/p/right')
    expect(state().cursor).toBe('/p/right')
  })

  it('says only where a held arrow stopped, with its runs and estimated cost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await open('index', threeProjects())
    await press('ArrowRight')
    await press('ArrowLeft')
    await press('ArrowLeft')
    expect(said()).toBe('')
    act(() => {
      vi.advanceTimersByTime(SAY_AFTER_MS)
    })
    expect(said()).toMatch(/^left, 5 runs, (no )?estimated cost.*tokens$/)
    expect(screen.getByTestId('galaxy-said').getAttribute('aria-live')).toBe('polite')
  })

  it('lists every project as text, and a button there opens it', async () => {
    await open('index', threeProjects())
    const buttons = within(screen.getByTestId('galaxy-list')).getAllByRole('button')
    expect(buttons.map((b) => b.textContent.split(',')[0])).toEqual(['mid', 'right', 'left'])
    act(() => {
      buttons[1]?.click()
    })
    expect(opened).toEqual(['/p/right'])
  })
})

describe('a project by keyboard', () => {
  const view = (): IndexView => viewOf([galaxy(project('/p/mid', 'mid', 0, 0, 40), runsOf(40))])

  it('starts on the newest run, and each arrow gives the ring and the card a pointer gives', async () => {
    await open('project', view())
    expect(state().hovered).toBe(row(0).runId)
    expect(tip()?.textContent).toContain(row(0).title)
    await press('ArrowRight')
    const next = state().hovered
    expect(next).not.toBe(row(0).runId)
    expect(tip()).not.toBeNull()
    await press('Enter')
    expect(opened).toEqual([next])
  })

  it('gives way to a pointer that moves, and not to one that is still', async () => {
    await open('project', view())
    act(() => {
      pointer(canvasOf(), 'pointermove', 5, 5)
    })
    await settle()
    expect(state().cursor).toBe(row(0).runId)
    act(() => {
      pointer(canvasOf(), 'pointermove', 6, 5)
    })
    await settle()
    expect(state().cursor).toBeNull()
    expect(tip()).toBeNull()
  })

  it('drops the ring and the card when focus leaves', async () => {
    await open('project', view())
    act(() => {
      canvasOf().blur()
    })
    await settle()
    expect(state()).toMatchObject({ cursor: null, hovered: null })
    expect(tip()).toBeNull()
  })

  it('keeps its run through a new view, and leaves Esc to the shell', async () => {
    const drawn = await open('project', view())
    await press('ArrowRight')
    const at = state().cursor
    expect(at).toMatch(/^run-/)
    drawn.rerender(<Field mode="project" view={view()} />)
    await settle()
    expect(state().cursor).toBe(at)
    expect(await press('Escape')).toBe(false)
  })
})

describe('reduced motion', () => {
  it('lands the camera on its first frame even if its timestamp predates Enter', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), addEventListener: noDraw, removeEventListener: noDraw }))
    await open('index', threeProjects(), '/p/right')
    // The browser stamps the frame before invoking its callbacks.
    vi.spyOn(performance, 'now').mockImplementation(() => clock + 17)
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => {
      canvasOf().dispatchEvent(event)
    })
    await settle(1)
    expect(state().camera.x).toBe(400)
    expect(opened).toEqual(['/p/right'])
  })
})
