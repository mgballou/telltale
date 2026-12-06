// The camera's pure rules — which project F and double-click pick, where a snap puts the
// camera, how deep the wheel goes, and when the snap HUD shows. The real check is
// `node scripts/app-check.mjs camera` against the built Windows app.

import { describe, expect, it } from 'vitest'

import { HULL_PAD } from '../src/galaxy/layout'
import type { GalaxyHull } from '../src/galaxy/layout'
import {
  DEEP_ZOOM_PAST_SNAP,
  MAX_ZOOM,
  PICK_MIN_PX,
  fSnapTarget,
  galaxyRadiusOf,
  hudShows,
  hullUnder,
  isAt,
  maxScaleFor,
  snapBadgeText,
  snapCamera,
  zoomText,
} from '../src/galaxy/snap'

/** A hull for galaxy radius `R` (the dashed hull is drawn 1.08 times wider). */
function hull(id: string, cx: number, cy: number, R: number): GalaxyHull {
  return { id, name: id, cx, cy, r: R * HULL_PAD, totalRuns: 1, visibleRuns: 1 }
}

const VIEW = { width: 1000, height: 600 }

describe('F: the hull that holds the view center, else the nearest hull edge', () => {
  it('snaps to the big galaxy whose hull holds the center, though a small one has the nearer center', () => {
    // (190, 0) is inside big's hull (205.2 wide), 190 from its center; tiny's center is 60 away.
    const hulls = [hull('big', 0, 0, 190), hull('tiny', 250, 0, 9.5)]
    expect(fSnapTarget(hulls, 190, 0)).toBe(0)
  })

  it('inside two overlapping hulls, snaps to the one whose center is nearest', () => {
    // (120, 0) is inside both. Small's center is 30 away, big's 120; but the point sits deeper
    // inside big's hull (96 from its edge against 24), and big comes first.
    const hulls = [hull('big', 0, 0, 200), hull('small', 150, 0, 50)]
    expect(fSnapTarget(hulls, 120, 0)).toBe(1)
  })

  it('in a gap, snaps to the galaxy whose hull edge is nearest, not the nearest center', () => {
    // From (260, 0): tiny's center is nearer (140 against 260), but big's hull edge is nearer
    // (260 - 205.2 = 54.8 against 140 - 10.26 = 129.7).
    const hulls = [hull('big', 0, 0, 190), hull('tiny', 400, 0, 9.5)]
    expect(fSnapTarget(hulls, 260, 0)).toBe(0)
    // Closer in to tiny, its edge is the nearer one.
    expect(fSnapTarget(hulls, 360, 0)).toBe(1)
  })

  it('gives the first of two at the same distance, and null with no galaxy', () => {
    expect(fSnapTarget([hull('a', -10, 0, 5), hull('b', 10, 0, 5)], 0, 0)).toBe(0)
    expect(fSnapTarget([hull('a', -10, 0, 50), hull('b', 10, 0, 50)], 0, 0)).toBe(0)
    expect(fSnapTarget([], 0, 0)).toBeNull()
  })
})

describe('double-click: the project under the pointer', () => {
  const hulls = [hull('big', 0, 0, 190), hull('tiny', 400, 0, 9.5)]

  it('picks the hull that holds the point, even when another center is nearer', () => {
    // (180, 0) is inside big's hull (205 wide) and 220 from tiny: big.
    expect(hullUnder(hulls, 180, 0, 1)).toBe(0)
    expect(hullUnder(hulls, 405, 3, 1)).toBe(1)
  })

  it('is null over empty space', () => {
    expect(hullUnder(hulls, 300, 0, 1)).toBeNull()
  })

  it(`lets a hull under ${String(PICK_MIN_PX)} px on screen be hit as if it were that big`, () => {
    // At s = 0.1 tiny's hull is about 1 px; 6 px off its center still picks it, 9 px does not.
    expect(hullUnder(hulls, 400 + 60, 0, 0.1)).toBe(1)
    expect(hullUnder(hulls, 400 + 90, 0, 0.1)).toBeNull()
  })
})

describe('snap camera: min(W, H) / (galaxyRadius * 2.5), centered', () => {
  it('fits the galaxy at 2.5 times its radius', () => {
    const h = hull('a', 40, -20, 100)
    expect(galaxyRadiusOf(h)).toBeCloseTo(100, 10)
    const cam = snapCamera(h, VIEW, 0.1)
    expect(cam).not.toBeNull()
    expect(cam?.x).toBe(40)
    expect(cam?.y).toBe(-20)
    expect(cam?.s).toBeCloseTo(600 / 250, 10)
  })

  it('never snaps further out than the full view, and has no answer on a 0 x 0 canvas', () => {
    expect(snapCamera(hull('a', 0, 0, 100), VIEW, 5)?.s).toBe(5)
    expect(snapCamera(hull('a', 0, 0, 100), { width: 0, height: 0 }, 1)).toBeNull()
  })
})

describe('wheel depth', () => {
  it(`zooms to ${String(MAX_ZOOM)}x the full view, or past the deepest snap, whichever is deeper`, () => {
    // A one-run galaxy snaps at 600 / 23.75 = 25.3; the full view here is 0.1.
    const hulls = [hull('big', 0, 0, 190), hull('tiny', 400, 0, 9.5)]
    expect(maxScaleFor(hulls, VIEW, 0.1)).toBeCloseTo((600 / (9.5 * 2.5)) * DEEP_ZOOM_PAST_SNAP, 10)
    expect(maxScaleFor([hull('big', 0, 0, 190)], VIEW, 1)).toBe(MAX_ZOOM)
  })
})

describe('snap HUD', () => {
  it('shows above 1.6x the full view while more than 8% from the snap scale', () => {
    expect(hudShows(1.6, 1, 10)).toBe(false)
    expect(hudShows(1.61, 1, 10)).toBe(true)
    // At the snap scale, or within 8% of it either way, it hides.
    expect(hudShows(10, 1, 10)).toBe(false)
    expect(hudShows(10.7, 1, 10)).toBe(false)
    expect(hudShows(9.3, 1, 10)).toBe(false)
    expect(hudShows(11, 1, 10)).toBe(true)
    expect(hudShows(9, 1, 10)).toBe(true)
    expect(hudShows(2, 0, 10)).toBe(false)
  })

  it('reads zoom X.X× and <project> · F to snap', () => {
    expect(zoomText(3.4)).toBe('zoom 3.4×')
    expect(zoomText(12.06)).toBe('zoom 12.1×')
    expect(snapBadgeText('billing-api')).toBe('billing-api · F to snap')
  })
})

describe('isAt', () => {
  it('holds within half a pixel and a thousandth of scale', () => {
    const target = { x: 10, y: 10, s: 2 }
    expect(isAt({ x: 10.2, y: 10, s: 2.001 }, target)).toBe(true)
    expect(isAt({ x: 10.3, y: 10, s: 2 }, target)).toBe(false)
    expect(isAt({ x: 10, y: 10, s: 2.01 }, target)).toBe(false)
  })
})
