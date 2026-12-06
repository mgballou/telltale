// RendererCore: the canvas a view draws on.
// A ResizeObserver watches the canvas
// itself, a media query watches the pixel ratio, and each surface keeps its own loop.
//
// It asks for an animation frame only after `wake()`, and again only while `onFrame` returns true.
// Nothing runs while nothing moves. A 0 x 0 canvas, before layout or while hidden, never reaches
// `onFrame`; the first real size draws at once.
//
// Mount it from a React effect and keep the camera, hover and fades in refs: a frame
// must never set React state.

export interface CanvasSurfaceOptions {
  /** Caps the backing store's pixel ratio. Default: the window's devicePixelRatio. */
  readonly maxDpr?: number
  /** After every size or pixel-ratio change, 0 x 0 included. Width and height are CSS px. */
  readonly onResize: (width: number, height: number, dpr: number) => void
  /** Draws a frame. Return true while something still moves, so another frame follows. */
  readonly onFrame: (ctx: CanvasRenderingContext2D, nowMs: number, width: number, height: number) => boolean
}

export interface SurfaceSize {
  readonly width: number
  readonly height: number
  readonly dpr: number
}

export class CanvasSurface {
  readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private readonly options: CanvasSurfaceOptions
  private readonly observer: ResizeObserver | null
  private dprQuery: MediaQueryList | null = null
  private width = 0
  private height = 0
  private dpr = 0
  private raf = 0
  private destroyed = false

  constructor(canvas: HTMLCanvasElement, options: CanvasSurfaceOptions) {
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('This webview has no Canvas 2D context')
    this.canvas = canvas
    this.ctx = ctx
    this.options = options
    this.observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            this.measure()
          })
        : null
    this.observer?.observe(canvas)
    this.measure()
  }

  get size(): SurfaceSize {
    return { width: this.width, height: this.height, dpr: this.dpr }
  }

  /** True when the canvas has no area to draw on. */
  get empty(): boolean {
    return !(this.width > 0 && this.height > 0)
  }

  /** Asks for one frame, unless one is already asked for. */
  wake(): void {
    if (this.destroyed || this.raf !== 0) return
    // Looked up on each call, not kept, so a page that wraps requestAnimationFrame sees every ask.
    this.raf = window.requestAnimationFrame(this.tick)
  }

  /** Reads the canvas's CSS size and the pixel ratio; on a change, resizes the backing store and draws. */
  measure(): void {
    if (this.destroyed) return
    const width = Math.max(0, this.canvas.clientWidth)
    const height = Math.max(0, this.canvas.clientHeight)
    const ratio = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
    const dpr = this.options.maxDpr !== undefined && this.options.maxDpr > 0 ? Math.min(this.options.maxDpr, ratio) : ratio
    if (width === this.width && height === this.height && dpr === this.dpr) return
    const dprChanged = dpr !== this.dpr
    this.width = width
    this.height = height
    this.dpr = dpr
    this.canvas.width = Math.round(width * dpr)
    this.canvas.height = Math.round(height * dpr)
    if (dprChanged) this.watchDpr()
    this.options.onResize(width, height, dpr)
    // Setting the backing size cleared the canvas. Draw now, inside the same task, so a resize
    // never shows a blank frame; the ResizeObserver runs after layout and before paint.
    if (this.raf !== 0) {
      window.cancelAnimationFrame(this.raf)
      this.raf = 0
    }
    this.render(performance.now())
  }

  destroy(): void {
    this.destroyed = true
    if (this.raf !== 0) window.cancelAnimationFrame(this.raf)
    this.raf = 0
    this.observer?.disconnect()
    this.dprQuery?.removeEventListener('change', this.onDprChange)
    this.dprQuery = null
  }

  private readonly tick = (nowMs: number): void => {
    this.raf = 0
    this.render(nowMs)
  }

  private readonly onDprChange = (): void => {
    this.measure()
  }

  private render(nowMs: number): void {
    if (this.destroyed || this.empty) return
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    if (this.options.onFrame(this.ctx, nowMs, this.width, this.height)) this.wake()
  }

  /** Moving the window to a screen with another pixel ratio changes no CSS size, so watch the ratio itself. */
  private watchDpr(): void {
    this.dprQuery?.removeEventListener('change', this.onDprChange)
    this.dprQuery = typeof window.matchMedia === 'function' ? window.matchMedia(`(resolution: ${String(window.devicePixelRatio)}dppx)`) : null
    this.dprQuery?.addEventListener('change', this.onDprChange)
  }
}
