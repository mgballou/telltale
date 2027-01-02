/**
 * Where each project's galaxy sits on the Index field.
 *
 * **The rule.** A project gets its center once, the first time the index holds a run
 * of it, and keeps it while it remains in the index: no later scan, filter, range or
 * new project moves it. Once every source has finished in one round without it, its slot is free
 * for a later addition (`ScanIndex` decides when). Projects
 * placed in the same pass go in the order they were first seen (their earliest run's
 * start, ties by id), so the same set gives the same field in any input order. Each one
 * takes the first point of an outward sunflower spiral from the origin that clears every
 * galaxy already placed by `GALAXY_GAP`, counting each galaxy at its reserve: the radius
 * it would have at `RESERVE_RUNS` times its runs. If a removed slot is reused, existing
 * centers stay fixed and the new project takes the first clear point.
 *
 * If growth would bring two hulls together, their dots pack into the space between
 * the existing centers. Placement of new centers still uses the full run counts.
 */

/** A galaxy's center, in world units. */
export interface GalaxySlot {
  readonly x: number
  readonly y: number
}

/** `9.5 * sqrt(runs)`. */
export const galaxyRadius = (runs: number): number => 9.5 * Math.sqrt(runs)
/** A hull is drawn this much wider than the galaxy radius. */
export const GALAXY_HULL_PAD = 1.08
const HULL_GAP = 1
/** The runs `galaxyRadius` was given; 0 for a value that is no radius. */
export const runsOfRadius = (radius: number): number => (Number.isFinite(radius) ? Math.round((radius / 9.5) ** 2) : 0)

/**
 * Constrain the drawn radii without changing centers or run counts. For each pair,
 * keep a smaller galaxy at its natural size if it fits in half the space. The
 * other can use what remains, with a gap between the hulls.
 * The sweep only tests pairs whose natural hulls can reach each other.
 */
export function fitGalaxyRadii<T extends { readonly galaxyCenter: GalaxySlot; readonly galaxyRadius: number }>(
  projects: readonly T[],
): readonly T[] {
  const largest = projects.reduce((max, project) => Math.max(max, project.galaxyRadius), 0)
  const byX = [...projects].sort((a, b) => a.galaxyCenter.x - b.galaxyCenter.x)
  const limits = new Map<T, number>()
  const limit = (project: T, radius: number): void => {
    limits.set(project, Math.min(limits.get(project) ?? project.galaxyRadius, radius))
  }
  for (const [i, a] of byX.entries()) {
    const reach = (a.galaxyRadius + largest) * GALAXY_HULL_PAD + HULL_GAP
    for (let j = i + 1; j < byX.length; j += 1) {
      const b = byX[j]
      if (b === undefined) break
      const dx = b.galaxyCenter.x - a.galaxyCenter.x
      if (dx >= reach) break
      const distance = Math.hypot(dx, b.galaxyCenter.y - a.galaxyCenter.y)
      const available = Math.max(0, (distance - HULL_GAP) / GALAXY_HULL_PAD)
      if (a.galaxyRadius + b.galaxyRadius <= available) continue
      const half = available / 2
      limit(a, Math.max(half, available - b.galaxyRadius))
      limit(b, Math.max(half, available - a.galaxyRadius))
    }
  }
  if (limits.size === 0) return projects
  return projects.map((project) => {
    const radius = limits.get(project)
    return radius === undefined || radius === project.galaxyRadius ? project : { ...project, galaxyRadius: radius }
  })
}

/** Room kept for a galaxy to grow: placement counts it at this many times its runs. */
export const RESERVE_RUNS = 4
/** World units between two reserves. */
export const GALAXY_GAP = 24
/** Spiral step: world units of radius per sqrt(step). Small enough to pack, large enough to be quick. */
const SPIRAL_STEP = 8
/** The golden angle, so spiral points never line up into spokes. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
/** Centers are kept to a hundredth of a world unit, so a saved field reads back exactly. */
const round = (v: number): number => Math.round(v * 100) / 100

/** How much room a galaxy of `runs` takes when the next one is placed. */
export const reserveOf = (runs: number): number => galaxyRadius(RESERVE_RUNS * Math.max(1, runs))

export interface PlacedGalaxy {
  readonly slot: GalaxySlot
  /** Its runs now: placement keeps clear of its reserve at this count. */
  readonly runs: number
}

export interface NewGalaxy<Id extends string> {
  readonly id: Id
  /** Its earliest run's start, in ms. */
  readonly firstSeen: number
  readonly runs: number
}

/** Grid cell, in world units, for finding the galaxies near a point. */
const CELL = 256

/** The galaxies placed so far, in grid cells, so a check looks only at its neighbors. */
class Field {
  readonly #cells = new Map<string, { x: number; y: number; reserve: number }[]>()
  #largest = 0

  add(x: number, y: number, reserve: number): void {
    const key = `${String(Math.floor(x / CELL))},${String(Math.floor(y / CELL))}`
    const cell = this.#cells.get(key)
    if (cell === undefined) this.#cells.set(key, [{ x, y, reserve }])
    else cell.push({ x, y, reserve })
    this.#largest = Math.max(this.#largest, reserve)
  }

  /** True when a galaxy of `reserve` at (x, y) keeps `GALAXY_GAP` from every one placed. */
  clear(x: number, y: number, reserve: number): boolean {
    const reach = Math.ceil((reserve + this.#largest + GALAXY_GAP) / CELL)
    const cx = Math.floor(x / CELL)
    const cy = Math.floor(y / CELL)
    for (let i = cx - reach; i <= cx + reach; i += 1) {
      for (let j = cy - reach; j <= cy + reach; j += 1) {
        for (const t of this.#cells.get(`${String(i)},${String(j)}`) ?? []) {
          if (Math.hypot(t.x - x, t.y - y) < t.reserve + reserve + GALAXY_GAP) return false
        }
      }
    }
    return true
  }
}

/** The k-th point of the spiral, kept to a hundredth. */
const spiral = (k: number): GalaxySlot => {
  const r = SPIRAL_STEP * Math.sqrt(k)
  return { x: round(r * Math.cos(k * GOLDEN_ANGLE)), y: round(r * Math.sin(k * GOLDEN_ANGLE)) }
}

/** Centers for `fresh`, clear of `placed` and of each other. `placed` is never moved. */
export function placeGalaxies<Id extends string>(
  placed: Iterable<PlacedGalaxy>,
  fresh: readonly NewGalaxy<Id>[],
): Map<Id, GalaxySlot> {
  const field = new Field()
  for (const p of placed) field.add(p.slot.x, p.slot.y, reserveOf(p.runs))
  const order = [...fresh].sort((a, b) => a.firstSeen - b.firstSeen || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  // Galaxies are only ever added, so a spiral point blocked for one reserve stays blocked
  // for it and for every larger one. Each search starts past the points known blocked,
  // which gives the same answer as starting at the origin, much sooner.
  const blockedBelow: { reserve: number; k: number }[] = []
  const out = new Map<Id, GalaxySlot>()
  for (const g of order) {
    const reserve = reserveOf(g.runs)
    let k = 0
    for (const b of blockedBelow) if (b.reserve <= reserve && b.k > k) k = b.k
    for (; ; k += 1) {
      const at = spiral(k)
      if (field.clear(at.x, at.y, reserve)) {
        field.add(at.x, at.y, reserve)
        out.set(g.id, at)
        break
      }
    }
    // Every point before k is blocked for this reserve, and k itself is now taken.
    blockedBelow.push({ reserve, k: k + 1 })
  }
  return out
}
