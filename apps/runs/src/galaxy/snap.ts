// The Index camera's rules: which project F and double-click snap to, where a snap puts the camera,
// how far the wheel may zoom, and when the snap HUD shows. Pure: no canvas, no clock.
//
// Three rules:
// - F snaps to the galaxy whose dashed hull holds the view's center; where several do, the one
//   whose center is nearest. In a gap it snaps to the galaxy whose hull edge is nearest. Taking
//   the nearest center instead could fly from the edge of a large galaxy to a one-run project.
// - The wheel stops at the full view, not at 0.6 of it, and zooms in far enough to reach every snap.

import { fitBox } from '../canvas'
import type { Camera2D, Viewport } from '../canvas'
import { HULL_PAD } from './layout'
import type { GalaxyHull } from './layout'

/** A snap fits a box `galaxyRadius * 2.5` on a side (`--rx-snap-fit-mult`). */
export const SNAP_FIT_MULT = 2.5
/** The HUD shows past this zoom over the full view... */
export const HUD_ZOOM_MIN = 1.6
/** ...and only while the scale is more than this share away from the target's snap. */
export const HUD_SNAP_TOLERANCE = 0.08
/** The wheel zooms in to at least this multiple of the full view. */
export const MAX_ZOOM = 40
/** And to at least this multiple of the deepest snap, so a wheel never jumps back from a snap. */
export const DEEP_ZOOM_PAST_SNAP = 2
/** A double-click this close to a tiny galaxy, in px, still picks it. */
export const PICK_MIN_PX = 8
/** The snap brackets sit this far out from the galaxy's center, in galaxy radii. */
export const BRACKET_PAD = 1.15

/** The galaxy's own radius (`Project.galaxyRadius`); the hull is drawn a little wider. */
export function galaxyRadiusOf(hull: GalaxyHull): number {
  return hull.r / HULL_PAD
}

/**
 * The camera a snap flies to: the galaxy centered, `min(W, H) / (galaxyRadius * 2.5)`, and never
 * further out than the full view. Null when the viewport is empty.
 */
export function snapCamera(hull: GalaxyHull, viewport: Viewport, fitScale: number): Camera2D | null {
  const side = galaxyRadiusOf(hull) * SNAP_FIT_MULT
  const camera = fitBox(hull.cx, hull.cy, side, side, viewport)
  if (camera === null) return null
  return { ...camera, s: Math.max(camera.s, fitScale) }
}

/**
 * F's pick from the world point (x, y), the view's center. If the point lies inside one or
 * more hulls (`hull.r`, the radius the scene draws and double-click tests), the one whose center is
 * nearest. In a gap, the galaxy whose hull edge is nearest: the smallest `distance - hull.r`. Ties
 * go to the first; null with no galaxy. The snap HUD brackets the same galaxy, so its badge's
 * "F to snap" names where F goes.
 */
export function fSnapTarget(hulls: readonly GalaxyHull[], x: number, y: number): number | null {
  let inside: number | null = null
  let insideDistance = Number.POSITIVE_INFINITY
  let edge: number | null = null
  let edgeGap = Number.POSITIVE_INFINITY
  for (const [i, hull] of hulls.entries()) {
    const d = Math.hypot(hull.cx - x, hull.cy - y)
    if (d <= hull.r && d < insideDistance) {
      insideDistance = d
      inside = i
    }
    if (d - hull.r < edgeGap) {
      edgeGap = d - hull.r
      edge = i
    }
  }
  return inside ?? edge
}

/**
 * Double-click: the galaxy whose hull holds the world point (x, y) at scale `s`. A hull smaller
 * than `PICK_MIN_PX` on screen counts as that big, so a one-run project can be hit. Where two
 * reach the point, the one it sits deeper inside wins. Null over empty space.
 */
export function hullUnder(hulls: readonly GalaxyHull[], x: number, y: number, s: number): number | null {
  if (!(s > 0)) return null
  let best: number | null = null
  let bestDepth = Number.POSITIVE_INFINITY
  for (const [i, hull] of hulls.entries()) {
    const reach = Math.max(hull.r, PICK_MIN_PX / s)
    const depth = Math.hypot(hull.cx - x, hull.cy - y) / reach
    if (depth <= 1 && depth < bestDepth) {
      bestDepth = depth
      best = i
    }
  }
  return best
}

/** The deepest the wheel zooms: 40x the full view, or twice the deepest snap, whichever is deeper. */
export function maxScaleFor(hulls: readonly GalaxyHull[], viewport: Viewport, fitScale: number): number {
  let deepest = 0
  for (const hull of hulls) {
    const snap = snapCamera(hull, viewport, fitScale)
    if (snap !== null && snap.s > deepest) deepest = snap.s
  }
  return Math.max(fitScale * MAX_ZOOM, deepest * DEEP_ZOOM_PAST_SNAP)
}

/** Above 1.6x the full view, and more than 8% from the target's snap scale. */
export function hudShows(scale: number, fitScale: number, snapScale: number): boolean {
  if (!(fitScale > 0) || !(scale > 0)) return false
  return scale / fitScale > HUD_ZOOM_MIN && Math.abs(scale - snapScale) / scale > HUD_SNAP_TOLERANCE
}

/** The HUD's zoom figure, `zoom 3.4×`. */
export function zoomText(zoom: number): string {
  return `zoom ${zoom.toFixed(1)}×`
}

/** The badge's text, `billing-api · F to snap`. */
export function snapBadgeText(name: string): string {
  return `${name} · F to snap`
}

/** Within half a pixel and a thousandth of scale of `target`: there is nowhere to go. */
export function isAt(camera: Camera2D, target: Camera2D): boolean {
  if (!(target.s > 0)) return false
  return Math.abs(camera.s / target.s - 1) < 1e-3 && Math.hypot(camera.x - target.x, camera.y - target.y) * camera.s < 0.5
}
