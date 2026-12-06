// @vitest-environment jsdom
// CanvasSurface's frame scheduling and its 0 x 0 case, with a hand-run
// requestAnimationFrame and ResizeObserver. The real check is
// `node scripts/app-check.mjs canvas-bench` against the built Windows app.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CanvasSurface } from '../src/canvas'

let rafQueue = new Map<number, FrameRequestCallback>()
let rafAsks = 0
let nextRaf = 1
let observers: { callback: ResizeObserverCallback; targets: Element[] }[] = []

function runFrame(nowMs: number): number {
  const due = [...rafQueue.values()]
  rafQueue = new Map()
  for (const callback of due) callback(nowMs)
  return due.length
}

function resizeAll(): void {
  for (const o of observers) o.callback([], {} as ResizeObserver)
}

const transforms: number[][] = []

function sizedCanvas(width: number, height: number): { canvas: HTMLCanvasElement; resize: (w: number, h: number) => void } {
  const canvas = document.createElement('canvas')
  let w = width
  let h = height
  Object.defineProperty(canvas, 'clientWidth', { get: () => w })
  Object.defineProperty(canvas, 'clientHeight', { get: () => h })
  const ctx = {
    setTransform: (...args: number[]) => {
      transforms.push(args)
    },
  }
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  return {
    canvas,
    resize: (nw, nh) => {
      w = nw
      h = nh
      resizeAll()
    },
  }
}

beforeEach(() => {
  rafQueue = new Map()
  rafAsks = 0
  nextRaf = 1
  observers = []
  transforms.length = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    rafAsks += 1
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
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] }
        observers.push(this.entry)
      }
      observe(target: Element) {
        this.entry.targets.push(target)
      }
      disconnect() {
        observers = observers.filter((o) => o !== this.entry)
      }
    },
  )
  vi.stubGlobal('devicePixelRatio', 2)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CanvasSurface', () => {
  it('draws once on mount, then asks for no frame while nothing moves', () => {
    const { canvas } = sizedCanvas(300, 150)
    const onFrame = vi.fn(() => false)
    const onResize = vi.fn()
    const surface = new CanvasSurface(canvas, { onResize, onFrame })
    expect(onResize).toHaveBeenCalledWith(300, 150, 2)
    expect(onFrame).toHaveBeenCalledTimes(1)
    expect(canvas.width).toBe(600)
    expect(canvas.height).toBe(300)
    expect(transforms).toEqual([[2, 0, 0, 2, 0, 0]])
    expect(rafAsks).toBe(0)
    for (let i = 0; i < 10; i += 1) runFrame(i * 16)
    expect(rafAsks).toBe(0)
    surface.destroy()
  })

  it('wakes for one frame, and keeps going only while onFrame returns true', () => {
    const { canvas } = sizedCanvas(300, 150)
    // Still on mount; then three frames of motion.
    let moving = 0
    const onFrame = vi.fn(() => (moving -= 1) > 0)
    const live = new CanvasSurface(canvas, { onResize: () => undefined, onFrame })
    expect(rafAsks).toBe(0)
    onFrame.mockClear()
    moving = 3
    live.wake()
    live.wake() // a second ask before the frame is the same frame
    expect(rafAsks).toBe(1)
    expect(runFrame(16)).toBe(1)
    expect(runFrame(32)).toBe(1)
    expect(runFrame(48)).toBe(1)
    expect(runFrame(64)).toBe(0)
    expect(onFrame).toHaveBeenCalledTimes(3)
    expect(rafAsks).toBe(3)
    live.destroy()
  })

  it('never calls onFrame at 0 x 0, and draws at once when a size arrives', () => {
    const { canvas, resize } = sizedCanvas(0, 0)
    const onFrame = vi.fn(() => true)
    const onResize = vi.fn()
    const surface = new CanvasSurface(canvas, { onResize, onFrame })
    expect(onResize).toHaveBeenCalledWith(0, 0, 2)
    surface.wake()
    runFrame(16)
    runFrame(32)
    expect(onFrame).not.toHaveBeenCalled()
    expect(surface.empty).toBe(true)
    expect(canvas.width).toBe(0)
    expect(rafAsks).toBe(1)

    resize(320, 200)
    expect(onResize).toHaveBeenLastCalledWith(320, 200, 2)
    expect(onFrame).toHaveBeenCalledTimes(1)
    expect(canvas.width).toBe(640)

    // Collapsing again stops the frames the last onFrame asked for.
    resize(0, 0)
    runFrame(48)
    expect(onFrame).toHaveBeenCalledTimes(1)
    surface.destroy()
  })

  it('caps the pixel ratio at maxDpr', () => {
    const { canvas } = sizedCanvas(100, 50)
    const onResize = vi.fn()
    const surface = new CanvasSurface(canvas, { maxDpr: 1.5, onResize, onFrame: () => false })
    expect(onResize).toHaveBeenCalledWith(100, 50, 1.5)
    expect(canvas.width).toBe(150)
    surface.destroy()
  })

  it('ignores a resize that changes nothing, and stops everything on destroy', () => {
    const { canvas, resize } = sizedCanvas(100, 50)
    const onFrame = vi.fn(() => true)
    const onResize = vi.fn()
    const surface = new CanvasSurface(canvas, { onResize, onFrame })
    expect(onFrame).toHaveBeenCalledTimes(1)
    resize(100, 50)
    expect(onResize).toHaveBeenCalledTimes(1)
    surface.destroy()
    expect(runFrame(16)).toBe(0)
    surface.wake()
    expect(rafQueue.size).toBe(0)
    expect(observers).toHaveLength(0)
  })
})
