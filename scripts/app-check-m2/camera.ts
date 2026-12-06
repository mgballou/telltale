/// <reference lib="dom" />
// `camera`: scroll zooms about the pointer, F and double-click snap in a 300 ms ease, Esc
// zooms back out, and past 1.6x the snap HUD brackets the project F would pick.
//
//   node scripts/app-check.mjs scan --cold --timeout 300              once, to leave your profile
//   node scripts/app-check.mjs camera --timeout 300                   your logs, from that profile
//   node scripts/app-check.mjs camera --spec-dataset --timeout 300    the 1,070-run spec dataset, a first scan
//
// It drives the real wheel, keys and mouse, and reads what happened from the app's own marks: each
// camera move ends with `runs:camera-move` (how it began, its project, its frame and draw times),
// and each view's `runs:index-frame` carries every galaxy's center and radius. From those it works
// out on its own which project F and double-click should pick, where a snap should land, and when
// the HUD should show, and holds the app to them. For each move it prints the duration, frames per
// second, frame p95, draw p95 and the project snapped to.
//
// F follows one rule: the galaxy whose dashed hull holds the view's center (the nearest center if
// several do), and in a gap the galaxy whose hull edge is nearest. The check finds, on whatever
// data it runs on, a point in a gap where the nearest center and the nearest hull edge belong to
// different galaxies, and a point inside a big galaxy's hull where another galaxy's center is
// nearer. It centers the view on each by wheel and drag, presses F, and holds the app to the F rule.
//
// Project ids are your folder paths, so it names a project by its rank by runs (`#3, 214 runs`);
// with `--spec-dataset`, whose names are fictional, it adds the folder name.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { isRecord, marksFrom, num, seedWarmProfile, sleep, str } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import { canvasBox, settled, until } from './index.ts'
import type { CanvasBox } from './index.ts'

const SNAP_MS = 300
const SNAP_FIT_MULT = 2.5
const HUD_ZOOM_MIN = 1.6
const HUD_SNAP_TOLERANCE = 0.08
const HUD_PICK_PX = 8
const HINT = 'scroll to zoom · F snap · ⌘K search'
/** One wheel notch, as a mouse sends it. */
const NOTCH = 100
/** The app's wheel: `s *= exp(-deltaY * 0.0015)`, so one notch in multiplies the scale by this. */
const NOTCH_ZOOM = Math.exp(NOTCH * 0.0015)
/** The dashed hull is drawn this much wider than `galaxyRadius` (layout.ts `HULL_PAD`). */
const HULL_PAD = 1.08
/** A probe point keeps this many screen px between it and every boundary that would change F's pick. */
const PROBE_MARGIN_PX = 6
/** How many of the biggest galaxies the probe search aims along, besides its grid. */
const PROBE_BIG = 30

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, args)
  else seedWarmProfile(profile, ['--warm'])
}

interface Cam {
  readonly x: number
  readonly y: number
  readonly s: number
}

interface Hull {
  readonly id: string
  readonly x: number
  readonly y: number
  /** `Project.galaxyRadius`; the dashed hull is drawn 1.08 times wider. */
  readonly r: number
  readonly runs: number
}

interface Field {
  readonly width: number
  readonly height: number
  readonly zoom: number
  readonly maxZoom: number
  readonly camera: Cam
  readonly hud: string | null
  readonly frames: number
  readonly hint: string
  readonly badge: string | null
  readonly badgeBox: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | null
  readonly zoomFigure: string | null
}

interface Move {
  readonly via: string
  readonly projectId: string | null
  readonly interrupted: boolean
  readonly startMs: number
  readonly durationMs: number
  readonly frames: number
  readonly frameMs: readonly number[]
  readonly drawMs: readonly number[]
  readonly zoomFrom: number
  readonly zoomTo: number
  readonly camera: Cam
}

function readField(): Field | null {
  const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')
  const raw = field?.dataset['state']
  if (field === null || field === undefined || raw === undefined) return null
  const state = JSON.parse(raw) as Omit<Field, 'hint' | 'badge' | 'badgeBox' | 'zoomFigure'>
  const badge = document.querySelector<HTMLElement>('[data-testid="snap-badge"]')
  const fieldRect = field.getBoundingClientRect()
  const badgeRect = badge?.getBoundingClientRect()
  return {
    ...state,
    hint: document.querySelector('[data-testid="galaxy-hint"]')?.textContent ?? '',
    // KeyHint keeps the name and `· F to snap` together with a no-break space.
    badge: badge === null ? null : (badge.textContent ?? '').replace(/ /g, ' '),
    badgeBox: badgeRect === undefined ? null : { x: badgeRect.left - fieldRect.left, y: badgeRect.top - fieldRect.top, w: badgeRect.width, h: badgeRect.height },
    zoomFigure: document.querySelector('[data-testid="snap-zoom"]')?.textContent ?? null,
  }
}

async function fieldNow(ctx: CheckContext): Promise<Field> {
  const f = await ctx.page.evaluate(readField)
  if (f === null) throw new Error('The galaxy field wrote no state')
  return f
}

const isCam = (v: unknown): v is Cam => isRecord(v) && typeof v['x'] === 'number' && typeof v['y'] === 'number' && typeof v['s'] === 'number'
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : [])

async function movesFrom(ctx: CheckContext, from: number): Promise<Move[]> {
  return (await marksFrom(ctx, 'runs:camera-move', from)).map((m) => {
    const d = m.detail
    return {
      via: str(d['via']),
      projectId: typeof d['projectId'] === 'string' ? d['projectId'] : null,
      interrupted: d['interrupted'] === true,
      startMs: num(d['startMs']),
      durationMs: num(d['durationMs']),
      frames: num(d['frames']),
      frameMs: nums(d['frameMs']),
      drawMs: nums(d['drawMs']),
      zoomFrom: num(d['zoomFrom']),
      zoomTo: num(d['zoomTo']),
      camera: isCam(d['camera']) ? d['camera'] : { x: Number.NaN, y: Number.NaN, s: Number.NaN },
    }
  })
}

const moveCount = async (ctx: CheckContext): Promise<number> => (await marksFrom(ctx, 'runs:camera-move', 0)).length

/** Every galaxy's center and radius, from the newest view's frame mark. */
async function hullsNow(ctx: CheckContext): Promise<Hull[]> {
  const last = (await marksFrom(ctx, 'runs:index-frame', 0)).at(-1)
  const raw = last?.detail['hulls']
  if (!Array.isArray(raw)) throw new Error('The frame mark carries no galaxy geometry')
  return raw.flatMap((h: unknown) =>
    isRecord(h) && typeof h['id'] === 'string' ? [{ id: h['id'], x: num(h['x']), y: num(h['y']), r: num(h['r']), runs: num(h['runs']) }] : [],
  )
}

/** Names a project without its path: rank by runs, and on the fictional corpus the folder name. */
function namer(hulls: readonly Hull[], spec: boolean): (id: string | null) => string {
  const ranked = [...hulls].sort((a, b) => b.runs - a.runs || (a.id < b.id ? -1 : 1))
  const rank = new Map(ranked.map((h, i) => [h.id, i + 1]))
  return (id) => {
    if (id === null) return 'none'
    const h = hulls.find((x) => x.id === id)
    const base = `#${String(rank.get(id) ?? 0)} of ${String(hulls.length)}, ${String(h?.runs ?? 0)} runs`
    return spec ? `${id.split(/[\\/]/).at(-1) ?? ''} (${base})` : base
  }
}

const fitScaleOf = (f: Field): number => f.camera.s / f.zoom

function snapCam(h: Hull, f: Field): Cam {
  return { x: h.x, y: h.y, s: Math.max(fitScaleOf(f), Math.min(f.width, f.height) / (h.r * SNAP_FIT_MULT)) }
}

function nearestTo(hulls: readonly Hull[], x: number, y: number): Hull | null {
  let best: Hull | null = null
  for (const h of hulls) if (best === null || Math.hypot(h.x - x, h.y - y) < Math.hypot(best.x - x, best.y - y)) best = h
  return best
}

/** The dashed hull's radius, the one the scene draws and double-click tests. */
const hullR = (h: Hull): number => h.r * HULL_PAD

/**
 * F's pick, worked out here on its own: the galaxy whose hull holds (x, y), the nearest
 * center if several do; in a gap, the galaxy whose hull edge is nearest. Ties go to the first.
 */
function fWanted(hulls: readonly Hull[], x: number, y: number): Hull | null {
  let inside: Hull | null = null
  let insideD = Number.POSITIVE_INFINITY
  let edge: Hull | null = null
  let edgeGap = Number.POSITIVE_INFINITY
  for (const h of hulls) {
    const d = Math.hypot(h.x - x, h.y - y)
    if (d <= hullR(h) && d < insideD) {
      inside = h
      insideD = d
    }
    if (d - hullR(h) < edgeGap) {
      edge = h
      edgeGap = d - hullR(h)
    }
  }
  return inside ?? edge
}

/** Which arm of the F rule picked `h` from (x, y), and whether it is also the nearest center. */
function fRuleOf(hulls: readonly Hull[], h: Hull, x: number, y: number): string {
  const inside = Math.hypot(h.x - x, h.y - y) <= hullR(h)
  const near = nearestTo(hulls, x, y)
  return `${inside ? 'the hull that holds the view center' : 'the nearest hull edge'}, ${near?.id === h.id ? 'also' : 'not'} the nearest center`
}

/**
 * A view center to press F from. `gap`: outside every hull, where the nearest hull edge is not the
 * nearest center's. `inside`: inside one hull only (`target`). `other` is the nearest center
 * besides the target's, and `lead` how much nearer it is than the target's own (negative when the
 * target's is nearer). `exact` holds when the F rule and the nearest center disagree there. `margin` is
 * how far, in world units, the point sits from any boundary that would change either pick.
 */
interface Probe {
  readonly kind: 'gap' | 'inside'
  readonly x: number
  readonly y: number
  readonly target: Hull
  readonly other: Hull
  readonly nearest: Hull
  readonly lead: number
  readonly exact: boolean
  readonly margin: number
}

function probeAt(hulls: readonly Hull[], x: number, y: number): Probe | null {
  let edge: Hull | null = null
  let g1 = Number.POSITIVE_INFINITY
  let g2 = Number.POSITIVE_INFINITY
  let holders = 0
  for (const h of hulls) {
    const g = Math.hypot(h.x - x, h.y - y) - hullR(h)
    if (g <= 0) holders += 1
    if (g < g1) {
      g2 = g1
      g1 = g
      edge = h
    } else if (g < g2) g2 = g
  }
  if (edge === null || holders > 1) return null
  const target = edge
  const other = nearestTo(
    hulls.filter((h) => h !== target),
    x,
    y,
  )
  if (other === null) return null
  const lead = Math.hypot(target.x - x, target.y - y) - Math.hypot(other.x - x, other.y - y)
  const exact = lead > 0
  if (holders === 0 && !exact) return null
  // In a gap: clear of every hull (g1), and of the next hull edge (g2 - g1).
  // Inside one hull: clear of its edge (-g1), and of every other hull (g2).
  // Either way, clear of the tie between the two centers (|lead|).
  const margin = holders === 0 ? Math.min(g1, g2 - g1, lead) : Math.min(-g1, g2, Math.abs(lead))
  return { kind: holders === 0 ? 'gap' : 'inside', x, y, target, other, nearest: exact ? other : target, lead, exact, margin }
}

/**
 * Searches for a probe of `kind` that a wheel zoom of at most `maxNotches` puts `PROBE_MARGIN_PX`
 * clear. It tries a grid over the field, and points along the line from each of the biggest
 * galaxies to every other. An exact probe wins: the biggest target, then the widest margin.
 *
 * Inside a hull, an exact probe needs a neighbor's center nearer than the hull's own. Placement
 * (agent-logs galaxy-layout.ts) keeps two galaxies' reserves, twice their radii, 24 apart, so that
 * needs a galaxy of about 800 runs or more beside a one-run project, or one that grew well past its
 * reserve. Without one, the search takes the closest call inside the biggest hull it can: the point
 * where another galaxy's center comes nearest to beating the hull's own.
 */
function findProbe(hulls: readonly Hull[], kind: Probe['kind'], fitScale: number, maxNotches: number): { probe: Probe; notches: number } | null {
  const points: [number, number][] = []
  let x0 = Number.POSITIVE_INFINITY
  let y0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  let y1 = Number.NEGATIVE_INFINITY
  for (const h of hulls) {
    x0 = Math.min(x0, h.x - hullR(h))
    y0 = Math.min(y0, h.y - hullR(h))
    x1 = Math.max(x1, h.x + hullR(h))
    y1 = Math.max(y1, h.y + hullR(h))
  }
  const GRID = 300
  for (let i = 0; i <= GRID; i += 1) for (let j = 0; j <= GRID; j += 1) points.push([x0 + ((x1 - x0) * i) / GRID, y0 + ((y1 - y0) * j) / GRID])
  const big = [...hulls].sort((a, b) => b.runs - a.runs).slice(0, PROBE_BIG)
  for (const h of big) {
    for (const o of hulls) {
      const d = Math.hypot(o.x - h.x, o.y - h.y)
      if (o === h || d === 0) continue
      const ux = (o.x - h.x) / d
      const uy = (o.y - h.y) / d
      const gap = d - hullR(h) - hullR(o)
      const radii: number[] = []
      for (let k = 0; k < 10; k += 1) radii.push(hullR(h) * (0.6 + (0.4 * k) / 10))
      for (let k = 1; k < 12 && gap > 0; k += 1) radii.push(hullR(h) + (gap * k) / 12)
      for (const r of radii) points.push([h.x + ux * r, h.y + uy * r])
    }
  }
  const bigIds = new Set(big.map((h) => h.id))
  const better = (p: Probe, q: Probe): boolean => {
    if (p.exact !== q.exact) return p.exact
    if (p.exact) return p.target.runs > q.target.runs || (p.target.runs === q.target.runs && p.margin > q.margin)
    return p.target.runs > q.target.runs || (p.target.runs === q.target.runs && p.lead > q.lead)
  }
  let best: { probe: Probe; notches: number } | null = null
  for (const [x, y] of points) {
    const p = probeAt(hulls, x, y)
    if (p === null || p.kind !== kind || !(p.margin > 0)) continue
    if (!p.exact && !bigIds.has(p.target.id)) continue
    const notches = Math.max(6, Math.ceil(Math.log(PROBE_MARGIN_PX / p.margin / fitScale) / Math.log(NOTCH_ZOOM)))
    if (notches > maxNotches) continue
    if (best === null || better(p, best.probe)) best = { probe: p, notches }
  }
  return best
}

/** What the HUD should bracket: F's pick, past 1.6x and more than 8% from its snap; else null. */
function hudWanted(hulls: readonly Hull[], f: Field): Hull | null {
  const near = fWanted(hulls, f.camera.x, f.camera.y)
  if (near === null) return null
  const s = f.camera.s
  return f.zoom > HUD_ZOOM_MIN && Math.abs(s - snapCam(near, f).s) / s > HUD_SNAP_TOLERANCE ? near : null
}

const toScreen = (c: Cam, f: Field, x: number, y: number): { x: number; y: number } => ({ x: f.width / 2 + (x - c.x) * c.s, y: f.height / 2 + (y - c.y) * c.s })
const toWorld = (c: Cam, f: Field, sx: number, sy: number): { x: number; y: number } => ({ x: (sx - f.width / 2) / c.s + c.x, y: (sy - f.height / 2) / c.s + c.y })

/** Within half a pixel and a thousandth of scale. */
const camsMatch = (a: Cam, b: Cam): boolean => Math.abs(a.s / b.s - 1) < 1e-3 && Math.hypot(a.x - b.x, a.y - b.y) * a.s < 0.5

const sorted = (xs: readonly number[]): number[] => [...xs].sort((a, b) => a - b)
const pct = (xs: readonly number[], p: number): number => sorted(xs)[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? 0
const mean = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length)

function moveLine(m: Move, project: string): string {
  const fps = m.frameMs.length === 0 ? 0 : 1000 / mean(m.frameMs)
  return [
    `${m.durationMs.toFixed(1)} ms`,
    `${String(m.frames)} frames`,
    `${fps.toFixed(0)} fps`,
    `frame p95 ${pct(m.frameMs, 0.95).toFixed(1)} ms`,
    `draw p95 ${pct(m.drawMs, 0.95).toFixed(2)} ms`,
    `zoom ${m.zoomFrom.toFixed(2)}x → ${m.zoomTo.toFixed(2)}x`,
    `project ${project}`,
  ].join(' · ')
}

/** The next move that began with `via`, once it has ended; then the field at rest after it. */
async function awaitMove(ctx: CheckContext, from: number, via: string): Promise<{ move: Move; field: Field }> {
  const move = await until(ctx, `a ${via} camera move`, 10, async () => (await movesFrom(ctx, from)).find((m) => m.via === via))
  const field = await until(ctx, 'the field at rest after the move', 5, async () => {
    const f = await fieldNow(ctx)
    return camsMatch(f.camera, move.camera) ? f : undefined
  })
  // The HUD's React render lands a moment after the frame.
  await sleep(150)
  return { move, field: await fieldNow(ctx) }
}

/**
 * Wheel notches at (x, y) in the canvas, sent 16 ms apart without waiting for each to come back,
 * as a fast spin of a mouse wheel sends them. Waiting on each round trip would pace the frames at
 * about 20 a second, which measures DevTools, not the drawing.
 */
async function wheel(ctx: CheckContext, box: CanvasBox, x: number, y: number, notches: number, dir: -1 | 1): Promise<void> {
  await ctx.page.mouse.move(box.left + x, box.top + y)
  const sent: Promise<void>[] = []
  for (let i = 0; i < notches; i += 1) {
    sent.push(ctx.page.mouse.wheel(0, dir * NOTCH))
    await sleep(16)
  }
  await Promise.all(sent)
}

/** A snap's ease must land 300 ms after the key, give or take one of its own frames. */
function checkSnapTiming(m: Move): string {
  if (m.interrupted) throw new Error(`The ${m.via} snap was cut short`)
  const frame = pct(m.frameMs, 0.5)
  const late = m.durationMs - SNAP_MS
  if (Math.abs(late) > frame) throw new Error(`The ${m.via} snap took ${m.durationMs.toFixed(1)} ms; one frame is ${frame.toFixed(1)} ms`)
  return `${late >= 0 ? '+' : ''}${late.toFixed(1)} ms against 300 (one frame ${frame.toFixed(1)} ms)`
}

function checkHud(hulls: readonly Hull[], f: Field, name: (id: string | null) => string): string {
  const want = hudWanted(hulls, f)
  if ((want?.id ?? null) !== f.hud) throw new Error(`At zoom ${f.zoom.toFixed(2)}x the HUD brackets ${name(f.hud)}; the rule says ${name(want?.id ?? null)}`)
  if (want === null) {
    if (f.badge !== null || f.zoomFigure !== null) throw new Error('The HUD is hidden in the state but its badge or zoom figure is drawn')
    return 'hidden'
  }
  if (f.badge === null || !f.badge.endsWith(' · F to snap') || f.badge.length <= ' · F to snap'.length) throw new Error('The badge does not read "<project> · F to snap"')
  const figure = `zoom ${f.zoom.toFixed(1)}×`
  if (f.zoomFigure !== figure) throw new Error(`The zoom figure reads ${JSON.stringify(f.zoomFigure)}, not ${JSON.stringify(figure)}`)
  const b = f.badgeBox
  if (b === null || b.x < 0 || b.y < 0 || b.x + b.w > f.width || b.y + b.h > f.height) throw new Error('The badge is outside the field')
  return `"<${name(want.id)}> · F to snap" and "${figure}"`
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info('data', spec ? "the 1,070-run spec dataset, a first scan" : 'your logs, from the profile the last scan --cold left')
  const shot = (name: string): Promise<string> => ctx.screenshot(spec ? `camera-spec-${name}` : `camera-${name}`)

  await ctx.step('the app opens on the Index and settles', async () => {
    await ctx.page.waitForLoadState('load')
    await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: ctx.timeoutSeconds * 1000 })
    await settled(ctx, ctx.timeoutSeconds)
  })

  const hulls = await hullsNow(ctx)
  const name = namer(hulls, spec)
  const box = await canvasBox(ctx)
  const full = await fieldNow(ctx)
  const fullCam = full.camera
  ctx.info('field', `${String(hulls.length)} projects, ${String(full.width)}×${String(full.height)} px, full-view scale ${fullCam.s.toFixed(4)}, wheel reaches ${full.maxZoom.toFixed(1)}x`)
  const report: string[] = []

  await ctx.step('the hint reads "scroll to zoom · F snap · ⌘K search"', async () => {
    if (full.hint !== HINT) throw new Error(`The hint reads ${JSON.stringify(full.hint)}`)
    ctx.info('hint', `"${full.hint}"`)
  })

  /** Presses Esc at the full view and holds that nothing moved and nothing was drawn. */
  const escAtFull = async (when: string): Promise<void> => {
    const before = await fieldNow(ctx)
    if (Math.abs(before.zoom - 1) > 1e-6 || !camsMatch(before.camera, fullCam)) throw new Error('The camera is not at the full view')
    if (before.hud !== null || before.badge !== null) throw new Error('The HUD shows at the full view')
    const from = await moveCount(ctx)
    await ctx.page.keyboard.press('Escape')
    await sleep(500)
    const after = await fieldNow(ctx)
    const moved = await movesFrom(ctx, from)
    if (moved.length > 0) throw new Error(`Esc at the full view started a ${moved.map((m) => m.via).join(', ')} move`)
    if (after.frames !== before.frames || !camsMatch(after.camera, before.camera)) throw new Error(`Esc at the full view drew ${String(after.frames - before.frames)} frames`)
    ctx.info(`Esc at the full view (${when})`, 'no move, no frame drawn, HUD hidden')
  }

  await ctx.step('at the full view the HUD hides and Esc does nothing', async () => {
    await escAtFull('first')
  })

  /**
   * From the full view: wheel in about the probe's point, drag it to the field's center, press F,
   * and hold the app to the F rule; then Esc back to the full view.
   */
  const fFromProbe = async (kind: Probe['kind']): Promise<void> => {
    const found = findProbe(hulls, kind, fullCam.s, Math.min(30, Math.floor(Math.log(full.maxZoom) / Math.log(NOTCH_ZOOM))))
    if (found === null) {
      throw new Error(
        kind === 'gap'
          ? 'No point in a gap where the nearest center and the nearest hull edge belong to different galaxies'
          : 'No point inside one of the biggest hulls only',
      )
    }
    const { probe, notches } = found
    // Wheel in with the pointer on the point, then drag the point to the center.
    let f = await fieldNow(ctx)
    const at = toScreen(f.camera, f, probe.x, probe.y)
    let from = await moveCount(ctx)
    await wheel(ctx, box, Math.round(at.x), Math.round(at.y), notches, -1)
    f = (await awaitMove(ctx, from, 'wheel')).field
    const now = toScreen(f.camera, f, probe.x, probe.y)
    const dx = Math.round(f.width / 2 - now.x)
    const dy = Math.round(f.height / 2 - now.y)
    if (Math.abs(dx) >= f.width || Math.abs(dy) >= f.height) throw new Error('The point left the field while zooming')
    const start = { x: box.left + f.width / 2 - Math.round(dx / 2), y: box.top + f.height / 2 - Math.round(dy / 2) }
    from = await moveCount(ctx)
    await ctx.page.mouse.move(start.x, start.y)
    await ctx.page.mouse.down()
    // Past the click slop first, so even a short drag counts as one.
    await ctx.page.mouse.move(start.x, start.y + 25, { steps: 2 })
    await ctx.page.mouse.move(start.x + dx, start.y + dy, { steps: 4 })
    await ctx.page.mouse.up()
    const view = (await awaitMove(ctx, from, 'drag')).field
    // The point the view really centers on, after whole-pixel pointer moves.
    const c = view.camera
    const here = probeAt(hulls, c.x, c.y)
    if (here?.kind !== kind || here.target.id !== probe.target.id || here.nearest.id !== probe.nearest.id) {
      throw new Error(`The view centered ${(Math.hypot(c.x - probe.x, c.y - probe.y) * c.s).toFixed(2)} px off the point, and the picks there changed`)
    }
    const px = (h: Hull): string => `${(Math.hypot(h.x - c.x, h.y - c.y) * c.s).toFixed(0)} px`
    const edgePx = (h: Hull): string => `${((Math.hypot(h.x - c.x, h.y - c.y) - hullR(h)) * c.s).toFixed(0)} px`
    const label = kind === 'gap' ? 'F from a gap' : 'F from inside a big hull'
    ctx.info(
      `${label}: view`,
      kind === 'gap'
        ? `zoom ${view.zoom.toFixed(2)}x, the center outside every hull, ${(here.margin * c.s).toFixed(1)} px clear of any boundary; nearest center ${name(probe.nearest.id)}, ${px(probe.nearest)} away; nearest hull edge ${name(probe.target.id)}, ${edgePx(probe.target)} away (center ${px(probe.target)})`
        : `zoom ${view.zoom.toFixed(2)}x, the center inside one hull only, ${(here.margin * c.s).toFixed(1)} px clear of any boundary; that hull ${name(probe.target.id)}, center ${px(probe.target)} away; the nearest other center ${name(probe.other.id)}, ${px(probe.other)} away`,
    )
    if (!probe.exact) {
      ctx.info(
        `${label}: no exact case`,
        `no point inside one hull has another galaxy's center nearer on this field (placement keeps reserves, twice each radius, 24 apart); this is the closest call, the other center ${(-probe.lead * c.s).toFixed(0)} px farther than the hull's own`,
      )
    }
    // The HUD names where F goes; hold it after F, so a wrong pick is reported first.
    let hudLine = ''
    let hudError: Error | null = null
    try {
      hudLine = checkHud(hulls, view, name)
    } catch (e) {
      hudError = e instanceof Error ? e : new Error('The HUD check failed')
    }
    from = await moveCount(ctx)
    await ctx.page.keyboard.press('f')
    const { move, field } = await awaitMove(ctx, from, 'f')
    if (move.projectId !== probe.target.id) {
      const which = move.projectId === probe.nearest.id ? ', the nearest center' : ''
      throw new Error(`F snapped to ${name(move.projectId)}${which}; the F rule picks ${name(probe.target.id)}, ${kind === 'gap' ? 'the nearest hull edge' : 'the hull that holds the center'}`)
    }
    if (hudError !== null) throw hudError
    const timing = checkSnapTiming(move)
    if (!camsMatch(field.camera, snapCam(probe.target, field))) throw new Error('F landed off the snap camera')
    ctx.info(label, moveLine(move, name(move.projectId)))
    const rule = fRuleOf(hulls, probe.target, c.x, c.y)
    ctx.info(`${label}: pick`, `${name(move.projectId)}, ${rule}${probe.exact ? ` (${name(probe.nearest.id)})` : ''}; ${timing}`)
    ctx.info(`${label}: HUD before F`, hudLine)
    report.push(`${label} · ${moveLine(move, name(move.projectId))}`)
    await shot(kind === 'gap' ? 'snap-f-gap' : 'snap-f-inside')
    from = await moveCount(ctx)
    await ctx.page.keyboard.press('Escape')
    const back = await awaitMove(ctx, from, 'esc')
    checkSnapTiming(back.move)
    if (!camsMatch(back.field.camera, fullCam)) throw new Error('Esc landed off the full view')
  }

  await ctx.step('F from a gap snaps to the galaxy with the nearest hull edge, not the nearest center', async () => {
    await fFromProbe('gap')
  })

  await ctx.step('F from inside a big hull snaps to that galaxy, even where another center is nearer', async () => {
    await fFromProbe('inside')
  })

  // Zoom in about the second-biggest galaxy's center, so F later starts away from the full view's pick.
  const ranked = [...hulls].sort((a, b) => b.runs - a.runs)
  const aim = ranked[1] ?? ranked[0]
  if (aim === undefined) throw new Error('No galaxy')

  await ctx.step('scroll in: the zoom keeps the point under the pointer, and the HUD brackets the project F would pick past 1.6x', async () => {
    const at = toScreen(fullCam, full, aim.x, aim.y)
    // Off the galaxy's center a little, so the nearest project is not just the one aimed at.
    const px = Math.round(Math.min(full.width - 60, Math.max(60, at.x + 40)))
    const py = Math.round(Math.min(full.height - 60, Math.max(60, at.y - 30)))
    let shown: Field | null = null
    let move: Move | null = null
    let worst = 0
    let before = full.camera
    for (let round = 0; round < 6 && shown === null; round += 1) {
      const from = await moveCount(ctx)
      await wheel(ctx, box, px, py, round === 0 ? 8 : 2, -1)
      const done = await awaitMove(ctx, from, 'wheel')
      move ??= done.move
      const f = done.field
      // The one screen point both cameras put on the same world point: where the zoom was anchored.
      const after = f.camera
      const k = 1 / before.s - 1 / after.s
      const fixed = { x: f.width / 2 + (after.x - before.x) / k, y: f.height / 2 + (after.y - before.y) / k }
      const off = Math.hypot(fixed.x - px, fixed.y - py)
      worst = Math.max(worst, off)
      // The pointer reaches the page in whole CSS px, so allow one pixel each way.
      if (!(off <= Math.SQRT2)) throw new Error(`The zoom was anchored ${off.toFixed(2)} px from the pointer`)
      before = after
      checkHud(hulls, f, name)
      if (f.hud !== null) shown = f
    }
    if (shown === null || move === null) throw new Error('No zoom showed the HUD')
    ctx.info('scroll in', moveLine(move, '—'))
    ctx.info('scroll in: anchor', `the world point under the pointer stayed put: the zoom's fixed point is ${worst.toFixed(2)} px from the pointer`)
    ctx.info('scroll in: wheel', 'notches sent 16 ms apart; a wheel draws only when a notch arrives, so the rate follows the wheel')
    ctx.info('HUD', `at zoom ${shown.zoom.toFixed(2)}x: ${checkHud(hulls, shown, name)}`)
    report.push(`scroll in · ${moveLine(move, '—')}`)
    await shot('hud')
  })

  await ctx.step('scroll out part way: the HUD follows the rule at every step', async () => {
    const before = await fieldNow(ctx)
    const from = await moveCount(ctx)
    await wheel(ctx, box, before.width / 2 - 70, before.height / 2 + 40, 3, 1)
    const { move, field } = await awaitMove(ctx, from, 'wheel')
    if (!(field.zoom < before.zoom && field.zoom > 1)) throw new Error(`Scrolling out went from ${before.zoom.toFixed(2)}x to ${field.zoom.toFixed(2)}x`)
    ctx.info('scroll out', moveLine(move, '—'))
    ctx.info('HUD', `at zoom ${field.zoom.toFixed(2)}x: ${checkHud(hulls, field, name)}`)
    report.push(`scroll out · ${moveLine(move, '—')}`)
  })

  await ctx.step('F snaps by the F rule from the zoomed view, in 300 ms', async () => {
    const before = await fieldNow(ctx)
    const want = fWanted(hulls, before.camera.x, before.camera.y)
    if (want === null) throw new Error('No galaxy to snap to')
    const atFull = fWanted(hulls, fullCam.x, fullCam.y)
    const from = await moveCount(ctx)
    await ctx.page.keyboard.press('f')
    const { move, field } = await awaitMove(ctx, from, 'f')
    if (move.projectId !== want.id) throw new Error(`F snapped to ${name(move.projectId)}; the F rule picks ${name(want.id)}`)
    const timing = checkSnapTiming(move)
    if (!camsMatch(field.camera, snapCam(want, field))) throw new Error('F landed off the snap camera min(W, H) / (galaxyRadius * 2.5)')
    if (field.hud !== null || field.badge !== null) throw new Error('The HUD shows once snapped')
    ctx.info('F', moveLine(move, name(move.projectId)))
    ctx.info('F: timing', timing)
    const how = fRuleOf(hulls, want, before.camera.x, before.camera.y)
    ctx.info('F: pick', `${how} from zoom ${before.zoom.toFixed(2)}x${atFull?.id === want.id ? ' (also the pick at the full view)' : ' (not the pick at the full view)'}; landed at ${field.zoom.toFixed(2)}x, HUD hidden`)
    // How close the call was: the two nearest hull edges from that view's center, in screen px.
    const c = before.camera
    const edges = hulls
      .map((h) => ({ h, px: (Math.hypot(h.x - c.x, h.y - c.y) - hullR(h)) * c.s }))
      .sort((a, b) => a.px - b.px)
      .slice(0, 2)
    ctx.info('F: hull edges', edges.map((e) => `${name(e.h.id)} ${e.px.toFixed(0)} px`).join('; '))
    report.push(`F · ${moveLine(move, name(move.projectId))}`)
    await shot('snap-f')
  })

  await ctx.step('Esc from the F snap flies back to the full view', async () => {
    const from = await moveCount(ctx)
    await ctx.page.keyboard.press('Escape')
    const { move, field } = await awaitMove(ctx, from, 'esc')
    const timing = checkSnapTiming(move)
    if (!camsMatch(field.camera, fullCam) || Math.abs(field.zoom - 1) > 1e-6) throw new Error(`Esc landed at zoom ${field.zoom.toFixed(3)}x, off the full view`)
    ctx.info('Esc from F', `${moveLine(move, '—')}; ${timing}`)
    report.push(`Esc from F · ${moveLine(move, '—')}`)
  })

  await ctx.step('at the full view again, Esc does nothing', async () => {
    await escAtFull('after Esc')
  })

  await ctx.step('double-click snaps to the project under the pointer, though another is nearer the center', async () => {
    const f = await fieldNow(ctx)
    const centerPick = nearestTo(hulls, f.camera.x, f.camera.y)
    // The biggest galaxy on screen that is not the center's pick, whose center sits clear of the edges.
    const target = [...hulls]
      .filter((h) => h.id !== centerPick?.id)
      .map((h) => ({ h, at: toScreen(f.camera, f, h.x, h.y), px: h.r * 1.08 * f.camera.s }))
      .filter((c) => c.px >= HUD_PICK_PX && c.at.x > 30 && c.at.y > 30 && c.at.x < f.width - 30 && c.at.y < f.height - 30)
      .sort((a, b) => b.px - a.px)[0]
    if (target === undefined || centerPick === null) throw new Error('No second galaxy big enough to double-click')
    const center = { x: f.width / 2, y: f.height / 2 }
    const pickAt = toScreen(f.camera, f, centerPick.x, centerPick.y)
    const from = await moveCount(ctx)
    await ctx.page.mouse.dblclick(box.left + target.at.x, box.top + target.at.y)
    const { move, field } = await awaitMove(ctx, from, 'dblclick')
    if (move.projectId !== target.h.id) throw new Error(`The double-click snapped to ${name(move.projectId)}; under the pointer was ${name(target.h.id)}`)
    const timing = checkSnapTiming(move)
    if (!camsMatch(field.camera, snapCam(target.h, field))) throw new Error('The double-click landed off the snap camera')
    if (field.hud !== null) throw new Error('The HUD shows once snapped')
    ctx.info('double-click', moveLine(move, name(move.projectId)))
    ctx.info('double-click: timing', timing)
    ctx.info(
      'double-click: pick',
      `clicked ${name(target.h.id)}, hull ${target.px.toFixed(0)} px, ${Math.hypot(target.at.x - center.x, target.at.y - center.y).toFixed(0)} px from the center; the center's nearest, ${name(centerPick.id)}, is ${Math.hypot(pickAt.x - center.x, pickAt.y - center.y).toFixed(0)} px from it`,
    )
    report.push(`double-click · ${moveLine(move, name(move.projectId))}`)
    await shot('snap-dblclick')
  })

  await ctx.step('Esc from the double-click snap flies back to the full view', async () => {
    const from = await moveCount(ctx)
    await ctx.page.keyboard.press('Escape')
    const { move, field } = await awaitMove(ctx, from, 'esc')
    const timing = checkSnapTiming(move)
    if (!camsMatch(field.camera, fullCam)) throw new Error('Esc landed off the full view')
    ctx.info('Esc from double-click', `${moveLine(move, '—')}; ${timing}`)
    report.push(`Esc from double-click · ${moveLine(move, '—')}`)
  })

  await ctx.step('Esc from a wheel zoom flies back to the full view', async () => {
    let from = await moveCount(ctx)
    await wheel(ctx, box, full.width * 0.3, full.height * 0.6, 6, -1)
    const zoomed = await awaitMove(ctx, from, 'wheel')
    from = await moveCount(ctx)
    await ctx.page.keyboard.press('Escape')
    const { move, field } = await awaitMove(ctx, from, 'esc')
    const timing = checkSnapTiming(move)
    if (!camsMatch(field.camera, fullCam)) throw new Error('Esc landed off the full view')
    ctx.info('Esc from wheel', `from ${zoomed.field.zoom.toFixed(2)}x: ${moveLine(move, '—')}; ${timing}`)
    report.push(`Esc from wheel · ${moveLine(move, '—')}`)
  })

  await ctx.step('the wheel stops at the full view going out', async () => {
    const from = await moveCount(ctx)
    await wheel(ctx, box, full.width * 0.7, full.height * 0.4, 4, 1)
    const { field } = await awaitMove(ctx, from, 'wheel')
    if (Math.abs(field.zoom - 1) > 1e-6) throw new Error(`Scrolling out at the full view went to ${field.zoom.toFixed(3)}x`)
    ctx.info('wheel out at the full view', `zoom stays ${field.zoom.toFixed(2)}x`)
    await shot('full')
  })

  for (const line of report) ctx.info('move', line)
}

export default defineCheck({
  description: 'The Index camera: scroll zoom about the pointer, F and double-click snaps in 300 ms, Esc back to the full view, and the snap HUD. --spec-dataset for the 1,070-run corpus.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
