// RendererCore: the Canvas 2D layer under the galaxy, the time strip, and
// later the river and the charts.

export { ALPHA_STEPS, ArcBuckets, alphaStep, alphaStepIndex } from './arc-bucket'
export type { ArcBucket } from './arc-bucket'
export {
  SNAP_MS,
  WHEEL_ZOOM_RATE,
  cameraAt,
  easeInOutCubic,
  fitBox,
  flyTo,
  isEmptyViewport,
  isUsableCamera,
  panFrom,
  projection,
  toScreen,
  toWorld,
  zoomAt,
} from './camera'
export type { Camera2D, CameraAnimation, Projection, Viewport } from './camera'
export { CanvasSurface } from './canvas-surface'
export type { CanvasSurfaceOptions, SurfaceSize } from './canvas-surface'
export { FADE_MS, restingFade, retarget, stepFade } from './fade'
export type { FadeState } from './fade'
export { HIT_CELL_PX, HIT_MIN_PX, HIT_PAD_PX, HitGrid, hitReachPx } from './hit-grid'
export type { HitGridIndex } from './hit-grid'
