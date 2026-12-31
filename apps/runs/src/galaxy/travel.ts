// Which project or run an arrow key goes to, by place on screen. Pure: no canvas, no clock.
//
// Two shipped rules are behind it. Google Maps puts a map's markers behind one Tab stop: Tab comes
// in, arrows go from marker to marker, Enter opens one, and Tab leaves. Figma keeps the page's
// text for a screen reader behind its canvas, and joins a run of quick moves into one announcement.

export type Arrow = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

const DIRECTION: Readonly<Record<Arrow, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}

export const isArrow = (key: string): key is Arrow => Object.hasOwn(DIRECTION, key)

/** A step sideways costs this much more than a step along the arrow, so the way stays straight. */
const SIDEWAYS = 2

export interface Stop {
  /** A project's id or a run's. */
  readonly id: string
  readonly x: number
  readonly y: number
}

/**
 * The stop an arrow goes to from `stops[from]`: the nearest in the quarter turn around the arrow.
 * When that quarter is empty, the nearest anywhere on the arrow's side. Null at the edge.
 *
 * The quarters are what makes every stop reachable. Taking the nearest on the whole side left a
 * dot in a galaxy of 412 that no arrow led to (test/galaxy-keys.test.tsx walks them all).
 */
export function nextStop(stops: readonly Stop[], from: number, arrow: Arrow): number | null {
  const start = stops[from]
  if (start === undefined) return null
  const [ux, uy] = DIRECTION[arrow]
  let inQuarter: number | null = null
  let quarterCost = Number.POSITIVE_INFINITY
  let onSide: number | null = null
  let sideCost = Number.POSITIVE_INFINITY
  for (const [i, stop] of stops.entries()) {
    const dx = stop.x - start.x
    const dy = stop.y - start.y
    const along = dx * ux + dy * uy
    if (i === from || !(along > 0)) continue
    const across = Math.abs(dx * uy) + Math.abs(dy * ux)
    const cost = along + SIDEWAYS * across
    if (across <= along && cost < quarterCost) {
      quarterCost = cost
      inQuarter = i
    }
    if (cost < sideCost) {
      sideCost = cost
      onSide = i
    }
  }
  return inQuarter ?? onSide
}
