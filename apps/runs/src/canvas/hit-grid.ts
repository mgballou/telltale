// RendererCore: the hit grid.
// The camera comes with each query, cells sit in a map of maps keyed by number, and a
// rebuild after `rebuild()` waits until the next query, at that query's scale. The query searches
// as many rings of cells as the largest dot's reach needs: at deep zoom one dot can span several
// cells, and a 3 x 3 search would miss a pointer on its outer edge.

import type { Camera2D, Viewport } from './camera'

/** A cell is 24 screen px on a side at the scale it was built for. */
export const HIT_CELL_PX = 24
/** A dot answers within `max(HIT_MIN_PX, radius + HIT_PAD_PX)` screen px of its center. */
export const HIT_MIN_PX = 6
export const HIT_PAD_PX = 3

export interface HitGridIndex<T> {
  /** `24 / cam.s` at the last build; 0 before the first query. */
  readonly cellSizeWorld: number
  rebuild(items: readonly T[], getPos: (item: T) => { x: number; y: number }): void
  queryPoint(
    screenX: number,
    screenY: number,
    camera: Camera2D,
    viewport: { width: number; height: number },
    getRadiusPx: (item: T) => number,
    isVisible: (item: T) => boolean,
  ): T | null
}

/** The screen distance within which a dot of screen radius `radiusPx` answers a point. */
export function hitReachPx(radiusPx: number): number {
  return Math.max(HIT_MIN_PX, radiusPx + HIT_PAD_PX)
}

export class HitGrid<T> implements HitGridIndex<T> {
  private size = 0
  private items: readonly T[] = []
  private getPos: (item: T) => { x: number; y: number } = () => ({ x: Number.NaN, y: Number.NaN })
  private cells = new Map<number, Map<number, T[]>>()
  /** Rings of cells around the pointer's cell that a query searches; at least 1. */
  private rings = 1

  get cellSizeWorld(): number {
    return this.size
  }

  /** Takes a new item list. The cells are built at the next query, for that query's scale. */
  rebuild(items: readonly T[], getPos: (item: T) => { x: number; y: number }): void {
    this.items = items
    this.getPos = getPos
    this.size = 0
    this.cells = new Map()
  }

  private build(size: number, getRadiusPx: (item: T) => number): void {
    this.size = size
    this.cells = new Map()
    let reach = 0
    for (const item of this.items) {
      const p = this.getPos(item)
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue
      const r = hitReachPx(getRadiusPx(item))
      if (r > reach) reach = r
      const gx = Math.floor(p.x / size)
      const gy = Math.floor(p.y / size)
      let column = this.cells.get(gx)
      if (column === undefined) {
        column = new Map()
        this.cells.set(gx, column)
      }
      const cell = column.get(gy)
      if (cell === undefined) column.set(gy, [item])
      else cell.push(item)
    }
    this.rings = Math.max(1, Math.ceil(reach / HIT_CELL_PX))
  }

  /**
   * The visible item closest to (screenX, screenY) within its reach, from the cells around the
   * point: 3 x 3 while every reach fits in one cell, more rings when a dot's reach is larger.
   * Null for an unusable camera or an empty viewport.
   */
  queryPoint(
    screenX: number,
    screenY: number,
    camera: Camera2D,
    viewport: Viewport,
    getRadiusPx: (item: T) => number,
    isVisible: (item: T) => boolean,
  ): T | null {
    if (!(camera.s > 0) || !Number.isFinite(camera.s) || !(viewport.width > 0 && viewport.height > 0)) return null
    const size = HIT_CELL_PX / camera.s
    if (size !== this.size) this.build(size, getRadiusPx)
    const wx = (screenX - viewport.width / 2) / camera.s + camera.x
    const wy = (screenY - viewport.height / 2) / camera.s + camera.y
    if (!Number.isFinite(wx) || !Number.isFinite(wy)) return null
    const gx = Math.floor(wx / size)
    const gy = Math.floor(wy / size)
    const ox = viewport.width / 2 - camera.x * camera.s
    const oy = viewport.height / 2 - camera.y * camera.s
    let best: T | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    const k = this.rings
    for (let i = -k; i <= k; i += 1) {
      const column = this.cells.get(gx + i)
      if (column === undefined) continue
      for (let j = -k; j <= k; j += 1) {
        const cell = column.get(gy + j)
        if (cell === undefined) continue
        for (const item of cell) {
          if (!isVisible(item)) continue
          const p = this.getPos(item)
          const d = Math.hypot(ox + p.x * camera.s - screenX, oy + p.y * camera.s - screenY)
          if (d < hitReachPx(getRadiusPx(item)) && d < bestDistance) {
            bestDistance = d
            best = item
          }
        }
      }
    }
    return best
  }
}
