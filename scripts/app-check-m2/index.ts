/// <reference lib="dom" />
// `index`: the app opens on the Index and draws every project's galaxy, one dot per run.
//
//   node scripts/app-check.mjs scan --cold --timeout 300             once, to leave your profile
//   node scripts/app-check.mjs index --timeout 120                   your logs, from that profile
//   node scripts/app-check.mjs index --spec-dataset --timeout 120    the 1,070-run spec dataset, a first scan
//   node scripts/app-check.mjs index --corpus --timeout 300          the 10,000-run corpus, a first scan
//   node scripts/app-check.mjs index --empty                         a profile with no sources
//
// It reads what the page drew from the field's `data-state` and the `runs:index-frame` and
// `runs:index-prompt` marks, and finds a dot to hover by reading the canvas's own pixels, so the
// app has no test hook. Per run it prints projects drawn, dots drawn, dots expected, the time from
// launch to the first full frame, the ring counts below and above 1.4x, and what a hover and a
// click changed. With a corpus it also watches the first scan fill the field. With `--empty` it
// checks the "Add log folders" prompt and its button.
//
// Your project names and titles are drawn on the canvas; this check prints counts only.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { marksFrom, noUnreachableWsl, num, seedWarmProfile, sleep, SOURCES_CONFIG } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const RING_ZOOM_MIN = 1.4

const isCorpus = (args: readonly string[]): boolean => args.includes('--corpus') || args.includes('--spec-dataset')

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--empty')) {
    // A saved list with no folders: the reader loads it and adds none of your defaults.
    mkdirSync(join(profile, 'config'), { recursive: true })
    writeFileSync(join(profile, 'config', SOURCES_CONFIG), `${JSON.stringify({ format: 1, sources: [] }, null, 2)}\n`)
  } else if (isCorpus(args)) {
    prepareCorpusProfile(profile, args)
  } else {
    seedWarmProfile(profile, ['--warm'])
  }
}

interface FieldState {
  readonly width: number
  readonly height: number
  readonly galaxies: number
  readonly projects: number
  readonly labels: number
  readonly dots: number
  readonly expected: number
  readonly visibleExpected: number
  readonly rings: number
  readonly ringRuns: number
  readonly subAgentRunsOnScreen: number
  readonly hovered: string | null
  readonly hoverRings: number
  readonly zoom: number
  readonly frames: number
}

interface Screen {
  readonly screen: string
  readonly hash: string
  readonly prompt: string
  readonly promptText: string
  readonly scanning: boolean
  readonly hint: string
  readonly tooltips: number
  readonly state: FieldState | null
}

function readScreen(): Screen {
  const shell = document.querySelector<HTMLElement>('[data-testid="app-shell"]')
  const index = document.querySelector<HTMLElement>('[data-testid="screen-index"]')
  const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')
  const raw = field?.dataset['state']
  return {
    screen: shell?.dataset['screen'] ?? '',
    hash: window.location.hash,
    prompt: index?.dataset['prompt'] ?? '',
    promptText: document.querySelector('[data-testid="galaxy-prompt"] span')?.textContent ?? '',
    scanning: index?.dataset['scanning'] === 'true',
    hint: document.querySelector('[data-testid="galaxy-hint"]')?.textContent ?? '',
    tooltips: document.querySelectorAll('[role="tooltip"]').length,
    state: raw === undefined ? null : (JSON.parse(raw) as FieldState),
  }
}

const screenNow = (ctx: CheckContext): Promise<Screen> => ctx.page.evaluate(readScreen)

export async function until<T>(ctx: CheckContext, what: string, seconds: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const found = await probe()
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`No ${what} within ${String(seconds)} s`)
    await sleep(100)
  }
}

/** The canvas's rectangle in the window and its pixel ratio. */
export interface CanvasBox {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export async function canvasBox(ctx: CheckContext): Promise<CanvasBox> {
  return ctx.page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="galaxy-canvas"]')
    if (canvas === null) throw new Error('No galaxy canvas')
    const r = canvas.getBoundingClientRect()
    return { left: r.left, top: r.top, width: r.width, height: r.height }
  })
}

/**
 * Pixels of the field as the window shows it: a CDP screenshot clipped to the canvas, decoded in
 * the page on an offscreen canvas and kept on `window` under `slot`. The galaxy's own canvas is
 * never read back: a readback moves Chrome's canvas from the GPU to the CPU, which rasterizes
 * overlapping strokes a little differently, and the frames after it would differ from the ones
 * before for no reason of the app's.
 */
async function shoot(ctx: CheckContext, box: CanvasBox, slot: string): Promise<void> {
  const png = await ctx.page.screenshot({ type: 'png', clip: { x: box.left, y: box.top, width: box.width, height: box.height } })
  await ctx.page.evaluate(
    async ([b64, key, cssWidth]) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const off = new OffscreenCanvas(bitmap.width, bitmap.height)
      const g = off.getContext('2d')
      if (g === null) throw new Error('No offscreen 2D context')
      g.drawImage(bitmap, 0, 0)
      const shots = ((window as unknown as { __indexShots?: Record<string, { w: number; h: number; scale: number; data: Uint8ClampedArray }> }).__indexShots ??= {})
      shots[key] = { w: bitmap.width, h: bitmap.height, scale: bitmap.width / cssWidth, data: g.getImageData(0, 0, bitmap.width, bitmap.height).data }
    },
    [png.toString('base64'), slot, box.width] as const,
  )
}

/**
 * From a shot: an isolated dot in a model color (not a gray dot, a label or the grid) for the
 * hover, and the densest patch of colored dots to zoom into. Points are CSS px in the canvas.
 */
function findDots(slot: string): { readonly lone: { x: number; y: number } | null; readonly densest: { x: number; y: number } | null; readonly colored: number } {
  const shot = (window as unknown as { __indexShots?: Record<string, { w: number; h: number; scale: number; data: Uint8ClampedArray }> }).__indexShots?.[slot]
  if (shot === undefined) return { lone: null, densest: null, colored: 0 }
  const { w: width, h: height, scale, data } = shot
  const colored = new Uint8Array(width * height)
  let count = 0
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    const r = data[i] ?? 0
    const g = data[i + 1] ?? 0
    const b = data[i + 2] ?? 0
    // Over the #14171C field a model color at alpha 1/3 still spreads its channels by 30 or more.
    if (Math.max(r, g, b) - Math.min(r, g, b) > 30) {
      colored[p] = 1
      count += 1
    }
  }
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= width || y >= height ? 0 : (colored[y * width + x] ?? 0))
  // Lone: the colored pixel with the fewest colored pixels in a ring 5 to 12 CSS px out, away from the edges.
  const inner = 5 * scale
  const outer = 12 * scale
  const margin = Math.round(40 * scale)
  const ring: [number, number][] = []
  for (let dy = -Math.ceil(outer); dy <= outer; dy += 2) {
    for (let dx = -Math.ceil(outer); dx <= outer; dx += 2) {
      const d = Math.hypot(dx, dy)
      if (d >= inner && d <= outer) ring.push([dx, dy])
    }
  }
  let lone: { x: number; y: number } | null = null
  let fewest = Infinity
  for (let y = margin; y < height - margin; y += 3) {
    for (let x = margin; x < width - margin; x += 3) {
      if (at(x, y) === 0) continue
      let crowd = 0
      for (const [dx, dy] of ring) crowd += at(x + dx, y + dy)
      if (crowd < fewest) {
        fewest = crowd
        lone = { x: x / scale, y: y / scale }
      }
    }
  }
  // Densest: the 48 px cell with the most colored pixels.
  const cell = Math.round(48 * scale)
  let best = 0
  let densest: { x: number; y: number } | null = null
  for (let cy = margin; cy + cell < height - margin; cy += cell) {
    for (let cx = margin; cx + cell < width - margin; cx += cell) {
      let n = 0
      for (let y = cy; y < cy + cell; y += 2) for (let x = cx; x < cx + cell; x += 2) n += at(x, y)
      if (n > best) {
        best = n
        densest = { x: (cx + cell / 2) / scale, y: (cy + cell / 2) / scale }
      }
    }
  }
  return { lone, densest, colored: count }
}

/** A box in CSS px inside the canvas, such as the run tooltip, that a diff leaves out. */
type Skip = { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number } | null

/** The pixels that differ between two shots, outside `skip`: how many, how many got brighter, and their box in CSS px. */
function diffShots([a, b, skip = null]: readonly [string, string, Skip?]): { readonly changed: number; readonly brighter: number; readonly box: { x0: number; y0: number; x1: number; y1: number } | null } {
  const shots = (window as unknown as { __indexShots?: Record<string, { w: number; h: number; scale: number; data: Uint8ClampedArray }> }).__indexShots
  const before = shots?.[a]
  const after = shots?.[b]
  if (before === undefined || after === undefined || before.w !== after.w || before.h !== after.h) return { changed: -1, brighter: 0, box: null }
  let changed = 0
  let brighter = 0
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (let i = 0, p = 0; i < after.data.length; i += 4, p += 1) {
    const d = Math.abs((after.data[i] ?? 0) - (before.data[i] ?? 0)) + Math.abs((after.data[i + 1] ?? 0) - (before.data[i + 1] ?? 0)) + Math.abs((after.data[i + 2] ?? 0) - (before.data[i + 2] ?? 0))
    if (d < 24) continue
    const k0 = after.scale
    const px = (p % after.w) / k0
    const py = Math.floor(p / after.w) / k0
    if (skip !== null && px >= skip.x0 && px < skip.x1 && py >= skip.y0 && py < skip.y1) continue
    changed += 1
    const lum = (x: Uint8ClampedArray): number => (x[i] ?? 0) + (x[i + 1] ?? 0) + (x[i + 2] ?? 0)
    if (lum(after.data) > lum(before.data)) brighter += 1
    const x = p % after.w
    const y = Math.floor(p / after.w)
    x0 = Math.min(x0, x)
    y0 = Math.min(y0, y)
    x1 = Math.max(x1, x)
    y1 = Math.max(y1, y)
  }
  const k = after.scale
  return { changed, brighter, box: changed === 0 ? null : { x0: x0 / k, y0: y0 / k, x1: (x1 + 1) / k, y1: (y1 + 1) / k } }
}

const marks = (ctx: CheckContext, name: string): Promise<Mark[]> => marksFrom(ctx, name, 0)

/** An error's `kind` alone: its message can hold your paths. */
function errorKind(error: unknown): string {
  return typeof error === 'object' && error !== null && 'kind' in error && typeof error.kind === 'string' ? error.kind : 'an error with no kind'
}

/** The field at rest: no scan, the last view drawn whole, and no new frame mark for a second and a half. */
export async function settled(ctx: CheckContext, seconds: number): Promise<Screen> {
  let lastCount = -1
  let quietSince = Date.now()
  return until(ctx, 'settled field (scan done, every dot drawn)', seconds, async () => {
    const s = await screenNow(ctx)
    const count = (await marks(ctx, 'runs:index-frame')).length
    if (count !== lastCount) {
      lastCount = count
      quietSince = Date.now()
    }
    if (s.scanning || s.state === null || count === 0) return undefined
    if (Date.now() - quietSince < 1500) return undefined
    await noUnreachableWsl(ctx)
    return s
  })
}

export async function pickRange(ctx: CheckContext, label: string): Promise<void> {
  await ctx.page.getByTestId('topbar-range').getByRole('tab', { name: label, exact: true }).click()
}

async function emptyProfile(ctx: CheckContext): Promise<void> {
  await ctx.step('a profile with no sources asks for log folders', async () => {
    const s = await until(ctx, 'no-sources prompt', ctx.timeoutSeconds, async () => {
      const now = await screenNow(ctx)
      return now.prompt === 'no-sources' ? now : undefined
    })
    if (s.screen !== 'index' || s.hash !== '#/') throw new Error(`The app opened on ${s.screen} (${s.hash})`)
    if (s.promptText !== 'No sources configured — open Sources to add log folders') throw new Error(`The prompt reads ${JSON.stringify(s.promptText)}`)
    ctx.info('prompt', `"${s.promptText}"`)
    await ctx.screenshot('index-empty')
  })
  await ctx.step('"Add log folders" opens Sources', async () => {
    await ctx.page.getByRole('button', { name: 'Add log folders' }).click()
    await ctx.page.locator('[data-testid="app-shell"][data-screen="sources"]').waitFor({ timeout: 10_000 })
    const hash = await ctx.page.evaluate(() => window.location.hash)
    if (hash !== '#/sources') throw new Error(`The button went to ${hash}`)
    ctx.info('button', 'Add log folders → #/sources')
  })
}

async function run(ctx: CheckContext): Promise<void> {
  const corpus = isCorpus(ctx.args)
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info(
    'data',
    ctx.args.includes('--empty')
      ? 'a profile with no sources'
      : spec
        ? "the 1,070-run spec dataset, a first scan"
        : corpus
          ? 'the 10,000-run corpus, a first scan'
          : 'your logs, from the profile the last scan --cold left',
  )

  await ctx.step('the app opens on the Index', async () => {
    await ctx.page.waitForLoadState('load')
    await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: ctx.timeoutSeconds * 1000 })
    const s = await screenNow(ctx)
    if (s.hash !== '#/') throw new Error(`The app opened on ${s.hash}`)
    ctx.info('start', `${s.hash} · screen ${s.screen}`)
  })

  if (ctx.args.includes('--empty')) {
    await emptyProfile(ctx)
    return
  }

  // With a corpus the launch is a first scan: watch the field until the scan ends.
  let scanningSeen = false
  let fillCounts: number[] = []
  if (corpus) {
    await ctx.step('while the first scan runs, the field says Scanning logs… and fills in', async () => {
      const seen = new Set<string>()
      await until(ctx, 'end of the first scan', ctx.timeoutSeconds, async () => {
        const s = await screenNow(ctx)
        if (s.prompt === 'scanning') {
          seen.add(s.promptText)
          scanningSeen = true
        }
        const promptMarks = await marks(ctx, 'runs:index-prompt')
        const frames = await marks(ctx, 'runs:index-frame')
        const done = frames.some((m) => m.detail['scanning'] === false && num(m.detail['dots']) > 0) && !s.scanning
        return done ? { promptMarks, frames } : undefined
      }).then(({ promptMarks, frames }) => {
        const prompted = promptMarks.some((m) => m.detail['prompt'] === 'scanning')
        if (!prompted) throw new Error('The field never showed the scanning prompt')
        for (const text of seen) if (text !== 'Scanning logs…') throw new Error(`The scanning prompt read ${JSON.stringify(text)}`)
        fillCounts = frames.filter((m) => m.detail['scanning'] === true).map((m) => num(m.detail['dots']))
        // "Fills in" means the dots grew while the scan ran: at least two counts, each above every
        // count before it. One scanning frame with dots is a field that appeared, not one that filled.
        let most = 0
        let rises = 0
        for (const n of fillCounts) {
          if (n > most) {
            most = n
            rises += 1
          }
        }
        if (rises < 2) throw new Error(`The dots did not rise twice while the scan ran: ${fillCounts.join(' → ') || 'no scanning frames'}`)
        ctx.info(
          'first scan',
          `prompt "Scanning logs…" ${scanningSeen ? 'seen on screen' : 'marked (gone before the check looked)'}; ${String(fillCounts.length)} frames while scanning, dots ${fillCounts.join(' → ')}`,
        )
      })
    })
  }

  const rest = await ctx.step('the field settles on 30d with one dot per run in range', async () => {
    const s = await settled(ctx, ctx.timeoutSeconds)
    const st = s.state
    if (st === null) throw new Error('The field wrote no state')
    if (st.dots !== st.expected) throw new Error(`${String(st.dots)} dots drawn, ${String(st.expected)} runs in range`)
    if (st.projects !== st.galaxies) throw new Error(`${String(st.projects)} hulls on screen of ${String(st.galaxies)} galaxies`)
    if (st.expected === 0) throw new Error('The range holds no runs')
    if (Math.abs(st.zoom - 1) > 1e-6) throw new Error(`The field rests at zoom ${st.zoom.toFixed(3)}, not the full view`)
    ctx.info('drawn', `${String(st.projects)} projects, ${String(st.dots)} dots drawn, ${String(st.expected)} expected (${String(st.visibleExpected)} visible), ${String(st.labels)} label tabs, field ${String(st.width)}×${String(st.height)}`)
    if (s.hint !== 'scroll to zoom · F snap · ⌘K search') throw new Error(`The hint reads ${JSON.stringify(s.hint)}`)
    return s
  })
  const expected = rest.state?.expected ?? 0

  await ctx.step('time from launch to the first full frame', async () => {
    const frames = await marks(ctx, 'runs:index-frame')
    const full = frames.find((m) => num(m.detail['dots']) === expected && num(m.detail['expected']) === expected)
    const paintAt = await ctx.page.evaluate(() => performance.getEntriesByName('runs:first-paint')[0]?.startTime ?? null)
    const launchToPaint = await ctx.msFromLaunchToMark('runs:first-paint')
    if (full === undefined || paintAt === null || launchToPaint === null) throw new Error('No frame drew every dot')
    const first = frames.find((m) => num(m.detail['dots']) > 0)
    ctx.timing('launch to first paint', launchToPaint)
    if (first !== undefined) ctx.timing(`launch to first frame with dots (${String(num(first.detail['dots']))})`, Math.round(launchToPaint + (first.at - paintAt)))
    ctx.timing('launch to first full frame', Math.round(launchToPaint + (full.at - paintAt)))
    ctx.info('frames', `${String(frames.length)} views drawn; the full one was view ${String(frames.indexOf(full) + 1)} (${full.detail['scanning'] === true ? 'during' : 'after'} the launch scan)`)
  })

  // Spec dataset: its runs fall between Oct 23 and Nov 21 2026, so `All` shows all 1,070.
  if (spec) {
    await ctx.step('pick All, which holds every corpus run', async () => {
      const before = (await marks(ctx, 'runs:index-frame')).length
      await pickRange(ctx, 'All')
      const s = await until(ctx, 'the All view', 30, async () => {
        const frames = await marksFrom(ctx, 'runs:index-frame', before)
        const now = await screenNow(ctx)
        return frames.some((m) => m.detail['range'] === 'all') && now.state !== null && now.state.dots === now.state.expected ? now : undefined
      })
      ctx.info('All', `${String(s.state?.projects ?? 0)} projects, ${String(s.state?.dots ?? 0)} dots drawn, ${String(s.state?.expected ?? 0)} expected`)
    })
  }

  await ctx.step('screenshot of the full view', async () => {
    await ctx.screenshot(spec ? 'index-spec' : corpus ? 'index-corpus' : 'index')
  })

  const box = await canvasBox(ctx)
  await ctx.page.mouse.move(box.left + 4, box.top + box.height / 2)
  await sleep(200)
  await shoot(ctx, box, 'full')
  const dots = await ctx.page.evaluate(findDots, 'full')
  ctx.info('pixels', `${String(dots.colored)} colored pixels in the field`)

  await ctx.step('hovering a dot draws one white ring, and the run tooltip opens', async () => {
    if (dots.lone === null) throw new Error('No lone colored dot on the canvas')
    // The pointer is parked on the field's blank left edge.
    const parked = await screenNow(ctx)
    if (parked.state?.hovered !== null) throw new Error('A dot is hovered with the pointer parked')
    await shoot(ctx, box, 'parked')
    await sleep(300)
    await shoot(ctx, box, 'still')
    const still = await ctx.page.evaluate(diffShots, ['parked', 'still'] as const)
    if (still.changed !== 0) throw new Error(`With nothing moving, ${String(still.changed)} pixels changed`)
    await ctx.page.mouse.move(box.left + dots.lone.x, box.top + dots.lone.y)
    await until(ctx, 'hovered dot', 5, async () => {
      const now = await screenNow(ctx)
      return now.state !== null && now.state.hovered !== null && now.state.hoverRings === 1 ? now : undefined
    })
    await sleep(100)
    await shoot(ctx, box, 'hover')
    // The run tooltip floats over the canvas; its own check is `rail`. The ring is judged outside it.
    const tip = await ctx.page.evaluate((b) => {
      const r = document.querySelector('[role="tooltip"]')?.getBoundingClientRect()
      return r === undefined ? null : { x0: r.left - b.left - 1, y0: r.top - b.top - 1, x1: r.right - b.left + 1, y1: r.bottom - b.top + 1 }
    }, box)
    const diff = await ctx.page.evaluate(diffShots, ['parked', 'hover', tip] as const)
    if (diff.box === null) throw new Error('Hovering changed no pixel')
    const w = diff.box.x1 - diff.box.x0
    const h = diff.box.y1 - diff.box.y0
    // The ring is around the dot nearest the pointer, which is within 6 px of it.
    const near = 6
    const contains = diff.box.x0 - near <= dots.lone.x && dots.lone.x <= diff.box.x1 + near && diff.box.y0 - near <= dots.lone.y && dots.lone.y <= diff.box.y1 + near
    if (w > 40 || h > 40 || !contains) throw new Error(`Hovering changed ${String(diff.changed)} pixels (${String(diff.brighter)} brighter) in a ${w.toFixed(0)}×${h.toFixed(0)} px box${contains ? '' : ' away from the pointer'}`)
    if (diff.brighter < diff.changed * 0.9) throw new Error(`Of ${String(diff.changed)} changed pixels only ${String(diff.brighter)} got brighter`)
    const tips = (await screenNow(ctx)).tooltips
    if (tips !== 1) throw new Error(`${String(tips)} tooltips showed`)
    ctx.info('hover', `1 ring; ${String(diff.changed)} pixels changed outside the tooltip, all in a ${w.toFixed(0)}×${h.toFixed(0)} px box around the pointer, ${String(diff.brighter)} brighter; 1 tooltip`)
    await ctx.screenshot(spec ? 'index-spec-hover' : corpus ? 'index-corpus-hover' : 'index-hover')
  })

  await ctx.step('a single click on a dot changes no route', async () => {
    if (dots.lone === null) throw new Error('No dot to click')
    const before = await screenNow(ctx)
    await ctx.page.mouse.click(box.left + dots.lone.x, box.top + dots.lone.y)
    await sleep(400)
    const after = await screenNow(ctx)
    if (after.hash !== before.hash || after.screen !== 'index') throw new Error(`The click went from ${before.hash} to ${after.hash} (${after.screen})`)
    ctx.info('click', `route still ${after.hash}, screen ${after.screen}`)
  })

  await ctx.step('rings: none at or below 1.4x, on every shown sub-agent run past it', async () => {
    if (dots.densest === null) throw new Error('No dense patch to zoom into')
    await ctx.page.mouse.move(box.left + dots.densest.x, box.top + dots.densest.y)
    const readings: FieldState[] = []
    for (let i = 0; i < 12; i += 1) {
      await ctx.page.mouse.wheel(0, -60)
      await sleep(150)
      const s = await screenNow(ctx)
      if (s.state !== null) readings.push(s.state)
      if (s.state !== null && s.state.zoom > RING_ZOOM_MIN * 1.25) break
    }
    const below = readings.filter((r) => r.zoom <= RING_ZOOM_MIN)
    const above = readings.filter((r) => r.zoom > RING_ZOOM_MIN)
    if (below.length === 0 || above.length === 0) throw new Error(`Zoom steps ${readings.map((r) => r.zoom.toFixed(2)).join(', ')} did not cross ${String(RING_ZOOM_MIN)}x`)
    const ringsBelow = below.filter((r) => r.rings > 0)
    if (ringsBelow.length > 0) throw new Error(`Rings drew at zoom ${ringsBelow.map((r) => r.zoom.toFixed(2)).join(', ')}`)
    const wrong = above.filter((r) => r.ringRuns !== r.subAgentRunsOnScreen)
    if (wrong.length > 0) throw new Error(`Past 1.4x, ${wrong.map((r) => `${String(r.ringRuns)} of ${String(r.subAgentRunsOnScreen)}`).join(', ')} sub-agent runs drew rings`)
    const top = above.at(-1)
    const last = below.at(-1)
    if (top === undefined || last === undefined) throw new Error('No readings')
    if (top.subAgentRunsOnScreen === 0) throw new Error('No run with sub-agents on screen past 1.4x')
    ctx.info('rings below', `zoom ${last.zoom.toFixed(2)}x: 0 rings, ${String(last.subAgentRunsOnScreen)} sub-agent runs on screen`)
    ctx.info('rings above', `zoom ${top.zoom.toFixed(2)}x: ${String(top.rings)} rings on ${String(top.ringRuns)} of ${String(top.subAgentRunsOnScreen)} sub-agent runs on screen`)
    await ctx.screenshot(spec ? 'index-spec-rings' : corpus ? 'index-corpus-rings' : 'index-rings')
  })

  const counts: Record<string, number> = {}
  const ranges = ['24h', '7d', '30d', 'All'] as const
  for (const label of ranges) {
    await ctx.step(`range ${label}: the field refits and draws its runs, or says none match`, async () => {
      const before = (await marks(ctx, 'runs:index-frame')).length
      await pickRange(ctx, label)
      const key = label === 'All' ? 'all' : label
      await until(ctx, `a ${label} view`, 30, async () => {
        const frames = await marksFrom(ctx, 'runs:index-frame', before)
        return frames.some((m) => m.detail['range'] === key) ? true : undefined
      })
      await sleep(300)
      const now = await screenNow(ctx)
      const st = now.state
      if (st === null) throw new Error('No field state')
      counts[label] = st.expected
      if (st.expected === 0) {
        if (now.prompt !== 'no-runs' || now.promptText !== 'No runs match active filters') throw new Error(`An empty range shows prompt ${JSON.stringify(now.prompt)}: ${JSON.stringify(now.promptText)}`)
        ctx.info(`${label}`, `0 runs: "${now.promptText}"`)
        await ctx.screenshot(`index-${label.toLowerCase()}-empty`)
      } else {
        if (st.dots !== st.expected) throw new Error(`${String(st.dots)} dots for ${String(st.expected)} runs`)
        if (Math.abs(st.zoom - 1) > 1e-6) throw new Error(`The new range kept zoom ${st.zoom.toFixed(2)}x`)
        ctx.info(`${label}`, `${String(st.galaxies)} projects, ${String(st.dots)} dots of ${String(st.expected)} runs`)
      }
    })
  }

  await ctx.step('the readout asks getIndexView for the same range and gets the same runs', async () => {
    const key = spec ? 'all' : '30d'
    const want = counts[spec ? 'All' : '30d'] ?? -1
    await ctx.page.evaluate("window.location.hash = '#/readouts'")
    await ctx.page.getByTestId('index-readout').waitFor({ timeout: 10_000 })
    await ctx.page.getByTestId('index-range').fill(key)
    await ctx.page.getByTestId('index-times').fill('1')
    const from = (await marks(ctx, 'runs:index-reply')).length
    await ctx.page.getByTestId('index-run').click()
    const reply = await until(ctx, 'readout reply', 30, async () => (await marksFrom(ctx, 'runs:index-reply', from)).find((m) => m.detail['cached'] !== true))
    if (reply.detail['ok'] !== true) throw new Error(`The readout's call failed: ${errorKind(reply.detail['error'])}`)
    const runs = num(reply.detail['runs'])
    if (runs !== want) throw new Error(`The Index drew ${String(want)} dots for ${key}; getIndexView says ${String(runs)} runs`)
    ctx.info('readout', `${key}: getIndexView ${String(runs)} runs, ${String(num(reply.detail['projects']))} projects; the Index drew ${String(want)} dots`)
  })

  ctx.info('runs by range', ranges.map((r) => `${r} ${String(counts[r] ?? 0)}`).join(', '))
}

export default defineCheck({
  description: 'The app opens on the Index: one dot per run, rings past 1.4x, one hover ring, a click opens nothing, empty and scanning prompts. --spec-dataset or --corpus for a corpus, --empty for no sources.',
  flags: ['--corpus', '--spec-dataset', '--empty'],
  prepare,
  run,
})

// The rail check drives the same field. `until`, `canvasBox`, `settled` and `pickRange`
// are exported where they are declared, as the camera check exports them.
export { findDots, prepare, screenNow, shoot }
export type { FieldState, Screen }
