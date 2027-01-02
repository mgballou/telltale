// RendererCore: the log-space camera and its cubic snap.
// Every function takes the camera and the viewport, so the galaxy, the river and the charts can each hold
// their own in a ref.
//
// A camera is usable only with finite x and y and a finite scale above zero. A 0 x 0 viewport has
// no fit, so `fitBox` answers null there rather than a zero scale whose log is -Infinity.

/** World center and scale (screen px per world unit). */
export interface Camera2D {
  x: number
  y: number
  s: number
}

/** A move from one camera to another, eased with `easeInOutCubic`. */
export interface CameraAnimation {
  readonly from: Camera2D
  readonly to: Camera2D
  readonly startMs: number
  readonly durationMs: number
}

/** The canvas's CSS size in pixels. */
export interface Viewport {
  readonly width: number
  readonly height: number
}

/** A world-to-screen map for one frame: `sx = ox + x * s`, `sy = oy + y * s`. */
export interface Projection {
  readonly s: number
  readonly ox: number
  readonly oy: number
}

/** A snap is a 300 ms ease (480 ms was "too slow"). */
export const SNAP_MS = 300

/** Wheel zoom multiplies the scale by `exp(-deltaY * WHEEL_ZOOM_RATE)`. */
export const WHEEL_ZOOM_RATE = 0.0015

/** `t < 0.5 ? 4t^3 : 1 - (-2t + 2)^3 / 2`, with t clamped to [0, 1]. */
export function easeInOutCubic(t: number): number {
  const k = Math.min(1, Math.max(0, t))
  return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2
}

export function isUsableCamera(camera: Camera2D): boolean {
  return Number.isFinite(camera.x) && Number.isFinite(camera.y) && Number.isFinite(camera.s) && camera.s > 0
}

export function isEmptyViewport(viewport: Viewport): boolean {
  return !(viewport.width > 0 && viewport.height > 0)
}

/**
 * Starts a move from `from` to `to`. A zero duration lands on the first frame. Null when either
 * camera is unusable or the duration is negative or non-finite.
 */
export function flyTo(from: Camera2D, to: Camera2D, startMs: number, durationMs: number = SNAP_MS): CameraAnimation | null {
  if (!isUsableCamera(from) || !isUsableCamera(to) || durationMs < 0 || !Number.isFinite(durationMs) || !Number.isFinite(startMs)) return null
  return { from: { ...from }, to: { ...to }, startMs, durationMs }
}

/**
 * The camera `nowMs` into a move: x and y linear in the eased time, the scale in log space,
 * `exp(lerp(ln(from.s), ln(to.s), k))`. `done` is true once the move has reached its target.
 */
export function cameraAt(animation: CameraAnimation, nowMs: number): { readonly camera: Camera2D; readonly done: boolean } {
  if (animation.durationMs === 0) return { camera: { ...animation.to }, done: true }
  const t = (nowMs - animation.startMs) / animation.durationMs
  if (t >= 1) return { camera: { ...animation.to }, done: true }
  const k = easeInOutCubic(t)
  const { from, to } = animation
  return {
    camera: {
      x: from.x + (to.x - from.x) * k,
      y: from.y + (to.y - from.y) * k,
      s: Math.exp(Math.log(from.s) + (Math.log(to.s) - Math.log(from.s)) * k),
    },
    done: false,
  }
}

export function projection(camera: Camera2D, viewport: Viewport): Projection {
  return {
    s: camera.s,
    ox: viewport.width / 2 - camera.x * camera.s,
    oy: viewport.height / 2 - camera.y * camera.s,
  }
}

export function toScreen(camera: Camera2D, viewport: Viewport, x: number, y: number): { readonly x: number; readonly y: number } {
  return {
    x: (x - camera.x) * camera.s + viewport.width / 2,
    y: (y - camera.y) * camera.s + viewport.height / 2,
  }
}

export function toWorld(camera: Camera2D, viewport: Viewport, sx: number, sy: number): { readonly x: number; readonly y: number } {
  return {
    x: (sx - viewport.width / 2) / camera.s + camera.x,
    y: (sy - viewport.height / 2) / camera.s + camera.y,
  }
}

/**
 * The camera that shows a world box of `worldWidth` x `worldHeight` centered on (cx, cy) whole.
 * Null when the viewport or the box is empty: there is no scale that fits.
 */
export function fitBox(cx: number, cy: number, worldWidth: number, worldHeight: number, viewport: Viewport): Camera2D | null {
  if (isEmptyViewport(viewport) || !(worldWidth > 0) || !(worldHeight > 0)) return null
  const camera = { x: cx, y: cy, s: Math.min(viewport.width / worldWidth, viewport.height / worldHeight) }
  return isUsableCamera(camera) ? camera : null
}

/**
 * Wheel zoom anchored at the pointer: the world point under (sx, sy) stays under it. The scale
 * is clamped to [minS, maxS]. An unusable result returns the camera unchanged.
 */
export function zoomAt(camera: Camera2D, viewport: Viewport, sx: number, sy: number, deltaY: number, minS: number, maxS: number): Camera2D {
  if (isEmptyViewport(viewport) || !isUsableCamera(camera)) return { ...camera }
  const anchor = toWorld(camera, viewport, sx, sy)
  const s = Math.min(maxS, Math.max(minS, camera.s * Math.exp(-deltaY * WHEEL_ZOOM_RATE)))
  const next = {
    x: anchor.x - (sx - viewport.width / 2) / s,
    y: anchor.y - (sy - viewport.height / 2) / s,
    s,
  }
  return isUsableCamera(next) ? next : { ...camera }
}

/** Drag pan: the world moves with the pointer, `dx` and `dy` in screen px from where the drag began. */
export function panFrom(start: Camera2D, dx: number, dy: number): Camera2D {
  const next = { x: start.x - dx / start.s, y: start.y - dy / start.s, s: start.s }
  return isUsableCamera(next) ? next : { ...start }
}
