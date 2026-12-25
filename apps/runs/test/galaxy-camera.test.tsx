// @vitest-environment jsdom
// The Index camera in jsdom — F, double-click, Esc, the wheel's limits, the snap HUD and
// the `runs:camera-move` mark — with a recording 2D context and a hand-run requestAnimationFrame
// whose clock is also `performance.now()`. The real check is `node scripts/app-check.mjs camera`.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { duration } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { GalaxyField } from '../src/galaxy/galaxy-field'
import { GalaxyScene, readPalette } from '../src/galaxy/galaxy-scene'
import type { SnapHudView } from '../src/galaxy/galaxy-scene'
import { HULL_PAD } from '../src/galaxy/layout'
import { useRunTooltip } from '../src/galaxy/run-tooltip'
import type { EventMessage, IndexView, ReplyMessage } from '../src/reader/api'
import { checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'
import { readerClient } from '../src/reader/client'
import { checkIndexViewRequest, indexRowOf, indexViewOf } from '../src/reader/index-view'
import { checkProjectViewRequest, projectViewOf } from '../src/reader/project-view'
import { checkSearchRequest, SearchIndex } from '../src/reader/search'
import { DAY, entry, PROJECTS, tools, unmeasured, WEB } from './project-fixtures'
import { galaxy, project, runsOf, viewOf } from './galaxy-fixtures'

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

/** A key press on `target` (the body unless given); true when the app took it. */
function key(name: string, target: Element = document.body): boolean {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event.defaultPrevented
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
const flush = (): Promise<void> =>
  new Promise((done) => {
    queueMicrotask(done)
  })

/** A big galaxy at the origin and a one-run galaxy 400 to its right. */
function bigAndTiny(): IndexView {
  return viewOf([galaxy(project('/p/big', 'big', 0, 0, 400), runsOf(400)), galaxy(project('/p/tiny', 'tiny', 400, 0, 1), runsOf(1, 1000))])
}

interface Mounted {
  readonly scene: GalaxyScene
  readonly canvas: HTMLCanvasElement
  readonly snaps: string[]
  readonly huds: (SnapHudView | null)[]
}

function mount(view: IndexView): Mounted {
  const canvas = document.createElement('canvas')
  sizeCanvas(canvas)
  document.body.append(canvas)
  const snaps: string[] = []
  const huds: (SnapHudView | null)[] = []
  const scene = new GalaxyScene(canvas, {
    palette: readPalette(null),
    onSnapProject: (p) => snaps.push(p.id),
    onSnapHud: (h) => huds.push(h),
  })
  scene.setView(view, META, true)
  runFrames()
  return { scene, canvas, snaps, huds }
}

/** Screen position of world point (x, y) under the scene's camera. */
function screenOf(scene: GalaxyScene, x: number, y: number): { x: number; y: number } {
  const c = scene.state().camera
  return { x: W / 2 + (x - c.x) * c.s, y: H / 2 + (y - c.y) * c.s }
}

/** Drags the view so world point (x, y) sits at the canvas center. */
function centerOn(m: Mounted, x: number, y: number): void {
  const at = screenOf(m.scene, x, y)
  pointer(m.canvas, 'pointerdown', W / 2, H / 2, { button: 0, pointerId: 1 })
  pointer(m.canvas, 'pointermove', W / 2 - (at.x - W / 2), H / 2 - (at.y - H / 2))
  pointer(m.canvas, 'pointerup', W / 2 - (at.x - W / 2), H / 2 - (at.y - H / 2), { button: 0, pointerId: 1 })
  runFrames()
}

const moves = (from: number): Record<string, unknown>[] =>
  (performance.getEntriesByName('runs:camera-move').slice(from) as PerformanceMark[]).map((m) => m.detail as Record<string, unknown>)
const moveCount = (): number => performance.getEntriesByName('runs:camera-move').length

/** The camera a snap to galaxy radius `R` at (x, y) should land on, in this 1000 x 600 view. */
const snapScale = (R: number): number => H / (R * 2.5)

describe('F', () => {
  it('from a gap, snaps to the galaxy whose hull edge is nearest, in 300 ms', () => {
    const m = mount(bigAndTiny())
    // From (250, 0) the tiny galaxy's center is nearer (150 against 250), but the big one's hull
    // edge is nearer (250 - 205.2 = 44.8 against 150 - 10.3 = 139.7).
    centerOn(m, 250, 0)
    expect(m.scene.state().camera.x).toBeCloseTo(250, 6)
    const before = moveCount()
    const start = clock
    expect(key('f')).toBe(true)
    runFrames()
    const [move] = moves(before)
    expect(move).toMatchObject({ via: 'f', projectId: '/p/big', interrupted: false })
    const duration = Number(move?.['durationMs'])
    expect(duration).toBeGreaterThanOrEqual(300)
    expect(duration).toBeLessThanOrEqual(316)
    expect(Number(move?.['startMs'])).toBe(start)
    const cam = m.scene.state().camera
    expect([cam.x, cam.y]).toEqual([0, 0])
    expect(cam.s).toBeCloseTo(snapScale(190), 6)
    expect(m.snaps).toEqual(['/p/big'])
    m.scene.destroy()
  })

  it('lets a second F during the ease run on to the same target, as a held key repeats', () => {
    const m = mount(bigAndTiny())
    centerOn(m, 350, 0)
    const before = moveCount()
    expect(key('f')).toBe(true)
    runFrames(5)
    expect(key('f')).toBe(true)
    runFrames(5)
    expect(key('f')).toBe(true)
    runFrames()
    const all = moves(before)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ via: 'f', projectId: '/p/tiny', interrupted: false })
    expect(Number(all[0]?.['durationMs'])).toBeLessThanOrEqual(316)
    const cam = m.scene.state().camera
    expect([cam.x, cam.y]).toEqual([400, 0])
    expect(cam.s).toBeCloseTo(snapScale(9.5), 6)
    m.scene.destroy()
  })

  it('from a gap nearer the small hull, snaps to the small galaxy', () => {
    const m = mount(bigAndTiny())
    // From (350, 0): the tiny hull's edge is 39.7 away, the big one's 144.8.
    centerOn(m, 350, 0)
    const before = moveCount()
    expect(key('f')).toBe(true)
    runFrames()
    expect(moves(before)[0]).toMatchObject({ via: 'f', projectId: '/p/tiny', interrupted: false })
    const cam = m.scene.state().camera
    expect([cam.x, cam.y]).toEqual([400, 0])
    expect(cam.s).toBeCloseTo(snapScale(9.5), 6)
    m.scene.destroy()
  })

  it('does nothing while focus is in a field', () => {
    const m = mount(bigAndTiny())
    const input = document.createElement('input')
    document.body.append(input)
    const before = moveCount()
    expect(key('f', input)).toBe(false)
    expect(rafQueue.size).toBe(0)
    expect(moveCount()).toBe(before)
    expect(m.snaps).toEqual([])
    m.scene.destroy()
  })
})

describe('double-click', () => {
  it('snaps to the project under the pointer, even when another is nearer the center', () => {
    const m = mount(bigAndTiny())
    // At the full view the big galaxy is nearest the center; double-click the tiny one.
    const tiny = screenOf(m.scene, 400, 0)
    const before = moveCount()
    pointer(m.canvas, 'dblclick', tiny.x, tiny.y)
    runFrames()
    expect(moves(before)[0]).toMatchObject({ via: 'dblclick', projectId: '/p/tiny', interrupted: false })
    expect(m.scene.state().camera.x).toBe(400)
    expect(m.snaps).toEqual(['/p/tiny'])
    m.scene.destroy()
  })

  it('does nothing over empty space', () => {
    const m = mount(bigAndTiny())
    const gap = screenOf(m.scene, 300, 0)
    const before = moveCount()
    pointer(m.canvas, 'dblclick', gap.x, gap.y)
    expect(rafQueue.size).toBe(0)
    expect(moveCount()).toBe(before)
    m.scene.destroy()
  })
})

describe('Esc', () => {
  it('flies back to the full view from a snap and from a wheel zoom, and does nothing at the full view', () => {
    const m = mount(bigAndTiny())
    const full = m.scene.state().camera
    // At the full view: nothing moves, and the key is left for anyone else.
    let before = moveCount()
    expect(key('Escape')).toBe(false)
    expect(rafQueue.size).toBe(0)
    expect(moveCount()).toBe(before)

    key('f')
    runFrames()
    before = moveCount()
    expect(key('Escape')).toBe(true)
    runFrames()
    expect(moves(before)[0]).toMatchObject({ via: 'esc', projectId: null, interrupted: false })
    expect(m.scene.state().camera).toEqual(full)
    expect(m.scene.state().zoom).toBeCloseTo(1, 10)

    pointer(m.canvas, 'wheel', 700, 200, { deltaY: -300 })
    runFrames()
    expect(m.scene.state().zoom).toBeGreaterThan(1.5)
    key('Escape')
    runFrames()
    expect(m.scene.state().camera).toEqual(full)
    m.scene.destroy()
  })
})

describe('the wheel', () => {
  it('stops at the full view going out, and is one move per gesture', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const m = mount(bigAndTiny())
    const before = moveCount()
    for (let i = 0; i < 5; i += 1) {
      pointer(m.canvas, 'wheel', 300, 300, { deltaY: 200 })
      runFrames()
    }
    expect(m.scene.state().zoom).toBeCloseTo(1, 10)
    expect(moveCount()).toBe(before)
    vi.advanceTimersByTime(250)
    const [move] = moves(before)
    expect(move).toMatchObject({ via: 'wheel', frames: 5, interrupted: false })
    expect(move?.['frameMs']).toEqual([16, 16, 16, 16])
    m.scene.destroy()
  })

  it('takes the camera from a snap under way, and the snap is marked as cut short', () => {
    const m = mount(bigAndTiny())
    const before = moveCount()
    key('f')
    runFrames(5)
    pointer(m.canvas, 'wheel', 500, 300, { deltaY: -100 })
    expect(moves(before)[0]).toMatchObject({ via: 'f', interrupted: true })
    m.scene.destroy()
  })
})

describe('snap HUD', () => {
  it('brackets the project F would pick past 1.6x, and hides at the full view, while easing and once snapped', async () => {
    const m = mount(bigAndTiny())
    await flush()
    expect(m.scene.state().hud).toBeNull()
    // Zoom in on the big galaxy's edge: past 1.6x and far from its snap scale.
    const big = screenOf(m.scene, 0, 0)
    pointer(m.canvas, 'wheel', big.x, big.y, { deltaY: -400 })
    runFrames()
    await flush()
    const s = m.scene.state()
    expect(s.zoom).toBeGreaterThan(1.6)
    expect(s.hud).toBe('/p/big')
    expect(m.huds.at(-1)).toEqual({ projectId: '/p/big', name: 'big', zoomText: `zoom ${s.zoom.toFixed(1)}×` })

    key('f')
    runFrames(3)
    await flush()
    expect(m.huds.at(-1)).toBeNull()
    runFrames()
    await flush()
    // Snapped: the scale is the snap's, so the HUD stays hidden.
    expect(m.scene.state().camera.s).toBeCloseTo(snapScale(190), 6)
    expect(m.scene.state().hud).toBeNull()
    expect(m.huds.at(-1)).toBeNull()
    m.scene.destroy()
  })

  it('is drawn by GalaxyField as a badge and a zoom figure', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
    render(<GalaxyField mode="index" view={bigAndTiny()} meta={META} fitKey="30d" ariaLabel="field" />)
    await act(async () => {
      runFrames()
      await flush()
    })
    expect(screen.queryByTestId('snap-badge')).toBeNull()
    const canvas = screen.getByTestId('galaxy-canvas')
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('no canvas')
    await act(async () => {
      pointer(canvas, 'wheel', W / 2, H / 2, { deltaY: -400 })
      runFrames()
      await flush()
    })
    // KeyHint keeps the name and `· F to snap` together with a no-break space.
    expect(screen.getByTestId('snap-badge').textContent.replace(/\u00a0/g, ' ')).toBe('big · F to snap')
    expect(screen.getByTestId('snap-zoom').textContent).toMatch(/^zoom \d+\.\d×$/)
  })
})

describe('the run tooltip through the camera', () => {
  const noSnap = (): undefined => undefined
  const VIEW = bigAndTiny()
  function Field({ mode = 'index', view = VIEW }: { mode?: 'index' | 'project'; view?: IndexView }) {
    const { onHoverRun, tooltip } = useRunTooltip()
    return (
      <>
        <GalaxyField mode={mode} view={view} meta={META} fitKey="30d" ariaLabel="field" onHoverRun={onHoverRun} onSnapProject={noSnap} />
        {tooltip}
      </>
    )
  }
  interface Seen {
    readonly hovered: string | null
    readonly zoom: number
    readonly camera: { readonly x: number; readonly y: number; readonly s: number }
  }
  const fieldState = (): Seen => JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as Seen
  const tip = (): HTMLElement | null => screen.queryByRole('tooltip', { hidden: true })
  const frames = (limit?: number): Promise<void> =>
    act(async () => {
      runFrames(limit)
      await flush()
      await flush()
    })

  it.each(['index', 'project'] as const)('refreshes usage under a stationary pointer in %s mode', async (mode) => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
    const missing = unmeasured(Date.now())
    const measured = entry(Date.now(), { runId: missing.runId })
    const view = (row: ReturnType<typeof indexRowOf>) => viewOf([
      galaxy(project(WEB, 'web-app', 0, 0, 1), [{ row, visible: true }]),
    ])
    const field = render(<Field mode={mode} view={view(indexRowOf(missing))} />)
    await frames()
    const canvas = screen.getByTestId('galaxy-canvas')
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('no canvas')
    pointer(canvas, 'pointermove', W / 2, H / 2)
    await frames()
    expect(tip()?.textContent).toContain('tokens unmeasured')

    field.rerender(<Field mode={mode} view={view(indexRowOf(measured))} />)
    await frames()
    expect(fieldState().hovered).toBe(missing.runId)
    expect(tip()?.textContent).toContain('1.0K tok')
    expect(tip()?.textContent).toContain('$1.00')
  })

  it('hides on Esc, F and a double-click, stays hidden through the ease, and comes back on the next move', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
    render(<Field />)
    await frames()
    const canvas = screen.getByTestId('galaxy-canvas')
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('no canvas')
    const full = fieldState().camera
    const at = (x: number, y: number, c = full): { x: number; y: number } => ({ x: W / 2 + (x - c.x) * c.s, y: H / 2 + (y - c.y) * c.s })

    // Hover the one-run galaxy's dot at the full view: the card opens.
    const tiny = at(400, 0)
    pointer(canvas, 'pointermove', tiny.x, tiny.y)
    await frames()
    expect(fieldState().hovered).toBe('run-1000')
    expect(tip()).not.toBeNull()

    // A double-click on it snaps there; the card goes at once and stays gone through the ease.
    pointer(canvas, 'dblclick', tiny.x, tiny.y)
    await frames(0)
    expect(tip()).toBeNull()
    await frames(5)
    expect(tip()).toBeNull()
    await frames()
    expect(fieldState().camera.x).toBe(400)
    // The dot now sits at the center; the pointer goes to it, and the card is back.
    pointer(canvas, 'pointermove', W / 2, H / 2)
    await frames()
    expect(fieldState().hovered).toBe('run-1000')
    expect(tip()).not.toBeNull()

    // Esc flies out to the full view. The card hides, and stays hidden while dots slide under the pointer.
    expect(key('Escape')).toBe(true)
    await frames(0)
    expect(tip()).toBeNull()
    await frames(5)
    expect(tip()).toBeNull()
    await frames()
    expect(fieldState().camera).toEqual(full)
    expect(tip()).toBeNull()
    // The next move over a dot shows the card again, at the pointer.
    pointer(canvas, 'pointermove', tiny.x, tiny.y)
    await frames()
    expect(fieldState().hovered).toBe('run-1000')
    expect(tip()).not.toBeNull()

    // F hides it too, until the pointer moves.
    expect(key('f')).toBe(true)
    await frames(0)
    expect(tip()).toBeNull()
    await frames()
    expect(fieldState().zoom).toBeGreaterThan(1)
    expect(tip()).toBeNull()
  })

  it('stays open when f is typed in an input or Escape is pressed in a dialog', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
    render(<Field />)
    await frames()
    const canvas = screen.getByTestId('galaxy-canvas')
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('no canvas')
    const full = fieldState().camera
    const tiny = { x: W / 2 + (400 - full.x) * full.s, y: H / 2 + (0 - full.y) * full.s }
    pointer(canvas, 'pointermove', tiny.x, tiny.y)
    await frames()
    expect(tip()).not.toBeNull()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const input = document.createElement('input')
    dialog.append(input)
    document.body.append(dialog)
    key('f', input)
    await frames(0)
    expect(tip()).not.toBeNull()
    key('Escape', dialog)
    await frames(0)
    expect(tip()).not.toBeNull()
  })
})

describe('hull geometry rides on the frame mark', () => {
  it('lists each galaxy center and radius', () => {
    const before = performance.getEntriesByName('runs:index-frame').length
    const m = mount(bigAndTiny())
    const mark = performance.getEntriesByName('runs:index-frame').slice(before)[0] as PerformanceMark | undefined
    const hulls = (mark?.detail as { hulls?: { id: string; r: number }[] } | undefined)?.hulls
    expect(hulls?.map((h) => h.id)).toEqual(['/p/big', '/p/tiny'])
    expect(hulls?.[1]?.r).toBeCloseTo(9.5, 10)
    expect(HULL_PAD).toBeGreaterThan(1)
    m.scene.destroy()
  })
})

it.each(['F', 'double-click', 'history', 'Record Esc', 'Compare breadcrumb'] as const)('keeps an Index filter on Project via %s', async (via) => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
  window.history.replaceState(null, '', '#/')
  const inputs = {
    entries: [entry(Date.now() - 3 * DAY, { toolsUsed: ['Bash'], toolCounts: tools({ Command: 1 }) }), entry(Date.now() - 60_000)],
    projects: PROJECTS,
    sources: [],
  }
  const search = new SearchIndex(inputs)
  const meta = { indexVersion: 1, scanning: false, elapsed: duration(1) }
  let receive: (message: EventMessage | ReplyMessage) => void
  const client = readerClient({
    onMessage(handler) {
      receive = handler
      return () => undefined
    },
    send(message) {
      if (!('call' in message)) return
      if (message.call === 'getIndexView') {
        const request = checkIndexViewRequest(message.params)
        if (!request.ok) throw new Error(request.error.kind)
        const reply = indexViewOf(request.value, inputs)
        receive(reply.ok ? { id: message.id, ok: true, result: reply.value, meta } : { id: message.id, ...reply })
      }
      if (message.call === 'getProjectView') {
        const request = checkProjectViewRequest(message.params)
        if (!request.ok) throw new Error(request.error.kind)
        const reply = projectViewOf(request.value, inputs)
        receive(reply.ok ? { id: message.id, ok: true, result: reply.value, meta } : { id: message.id, ...reply })
      }
      if (message.call === 'getCompareView') {
        const request = checkCompareViewRequest(message.params)
        if (!request.ok) throw new Error(request.error.kind)
        const reply = compareViewOf(request.value, inputs)
        receive(reply.ok ? { id: message.id, ok: true, result: reply.value, meta } : { id: message.id, ...reply })
      }
      if (message.call === 'search') {
        const request = checkSearchRequest(message.params)
        if (!request.ok) throw new Error(request.error.kind)
        receive({ id: message.id, ok: true, result: search.search(request.value), meta })
      }
    },
  })
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: noDraw })
  const user = userEvent.setup()
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  await act(flush)
  await user.click(screen.getByTestId('topbar-search'))
  await user.type(screen.getByTestId('search-palette-input'), 'Bash')
  await user.click(await screen.findByRole('option', { name: /Bash/ }))
  await screen.findByRole('button', { name: 'Remove tool: Bash' })
  await act(async () => {
    runFrames()
    await flush()
  })

  const canvas = screen.getByTestId('galaxy-canvas')
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('no canvas')
  if (via === 'F') {
    await user.keyboard('f')
  } else if (via === 'double-click') {
    pointer(canvas, 'dblclick', W / 2, H / 2)
  } else if (via === 'Record Esc') {
    window.history.pushState({ returnProjectId: WEB }, '', `#/run/${inputs.entries[0]?.runId ?? ''}`)
    fireEvent.popState(window)
    await screen.findByTestId('route-record')
    await user.keyboard('{Escape}')
  } else if (via === 'Compare breadcrumb') {
    window.history.pushState(null, '', `#/compare/${encodeURIComponent(WEB)}`)
    fireEvent.popState(window)
    await user.click(await screen.findByRole('button', { name: 'web-app' }))
  } else {
    window.history.pushState(null, '', `#/project/${encodeURIComponent(WEB)}`)
    fireEvent.popState(window)
  }
  await act(async () => {
    runFrames()
    await flush()
  })
  await screen.findByTestId('route-project')
  // Of the project's two runs, only the older ran Bash.
  await screen.findByLabelText('RUNS: 1')
  screen.getByLabelText('EST.: $1.00')
  screen.getByLabelText('TOKENS: 1.0K')
  screen.getByRole('button', { name: 'Remove tool: Bash' })
  await user.click(screen.getByText('24h'))
  await screen.findByLabelText('RUNS: 0')
  expect(screen.getAllByText('No runs match active filters').length).toBeGreaterThan(0)
  expect(screen.queryByText('No runs in range')).toBeNull()
  await user.keyboard('{Escape}')
  await screen.findByTestId('route-index')
  screen.getByRole('button', { name: 'Remove tool: Bash' })
})
