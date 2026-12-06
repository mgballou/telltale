/// <reference lib="dom" />
// `table`: open the gallery's Table section in the built app, scroll the 3,120-row step
// table top to bottom twice (real mouse wheel, then a steady four-second fling) and report frames
// per second and the slowest frame; sort by clicking headers; check numbers align right; move the
// selection with the keyboard and fire the row action with Enter; screenshot each state.

import { GALLERY_ROUTE, RUN_ROW_COUNT, STEP_ROW_COUNT } from '../../../apps/runs/src/routes/gallery-ids.ts'
import { makeSteps } from '../../../apps/runs/src/routes/gallery-table-data.ts'
import { ALL_TOKENS } from '../../../apps/runs/src/tokens/tokens.ts'
import { defineCheck } from '../check-api.ts'

/** A token's hex value as getComputedStyle writes a color. */
function rgb(token: string): string {
  const value = ALL_TOKENS.find((t) => t.name === token)?.value
  if (value === undefined || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`No hex token ${token}`)
  const n = Number.parseInt(value.slice(1), 16)
  return `rgb(${String((n >> 16) & 255)}, ${String((n >> 8) & 255)}, ${String(n & 255)})`
}

function expectEqual(what: string, got: string, want: string): void {
  if (got !== want) throw new Error(`${what}: got ${got}, expected ${want}`)
}

/** What one scroll pass measured in the page. */
interface ScrollRun {
  readonly frames: number
  readonly ms: number
  readonly fps: number
  readonly slowest: number
  readonly p95: number
  readonly over20: number
  readonly gapFrames: number
  readonly longTasks: number
  readonly reachedBottom: boolean
  readonly maxRowsInDom: number
}

/** Frames-per-second floor for a pass. WebView2 on this PC paints at 60 Hz. */
const MIN_FPS = 50
/** The slowest single frame a pass may take, in ms. */
const MAX_FRAME_MS = 100

const STEPS = '[data-testid="table-steps"]'
const RUNS = '[data-testid="table-runs"]'

export default defineCheck({
  description: 'Scroll 3,120 rows in the gallery and report fps and the slowest frame; sort, align, keyboard and screenshots.',
  async run(ctx) {
    const { page } = ctx
    const wait = ctx.timeoutSeconds * 1000
    const steps = makeSteps(STEP_ROW_COUNT)

    const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    const viewport = (frame: string) => `${frame} [data-slot="table-viewport"]`
    const header = (frame: string, columnId: string) => `${frame} th[data-column-id="${columnId}"]`
    const readout = async (id: string) => (await page.getByTestId(id).textContent())?.trim() ?? ''

    async function setScrollTop(frame: string, top: number): Promise<void> {
      await page.locator(viewport(frame)).evaluate((el, t) => {
        el.scrollTop = t
      }, top)
      await settle()
      await settle()
    }

    /** The rendered data rows of a table, top to bottom: id and each cell's text. */
    async function renderedRows(frame: string): Promise<{ id: string; cells: string[] }[]> {
      return page.locator(`${frame} tr[data-row-id]`).evaluateAll((rows) =>
        rows.map((r) => ({ id: r.getAttribute('data-row-id') ?? '', cells: [...r.children].map((c) => c.textContent.trim()) })),
      )
    }

    /** The rows a person can see: inside the viewport and below the sticky header. */
    async function visibleRows(frame: string): Promise<{ id: string; rowIndex: number; cells: string[] }[]> {
      return page.locator(viewport(frame)).evaluate((vp) => {
        const box = vp.getBoundingClientRect()
        const head = vp.querySelector('thead th')?.getBoundingClientRect().bottom ?? box.top
        return [...vp.querySelectorAll('tr[data-row-id]')]
          .filter((r) => {
            const b = r.getBoundingClientRect()
            return b.top >= head - 0.5 && b.bottom <= box.bottom + 0.5
          })
          .map((r) => ({
            id: r.getAttribute('data-row-id') ?? '',
            rowIndex: Number(r.getAttribute('aria-rowindex')),
            cells: [...r.children].map((c) => c.textContent.trim()),
          }))
      })
    }

    async function selectedRow(frame: string): Promise<{ id: string; rowIndex: number; inView: boolean } | null> {
      return page.locator(viewport(frame)).evaluate((vp) => {
        const row = vp.querySelector('tr[aria-selected="true"]')
        if (row === null) return null
        const box = vp.getBoundingClientRect()
        const head = vp.querySelector('thead th')?.getBoundingClientRect().bottom ?? box.top
        const b = row.getBoundingClientRect()
        return { id: row.getAttribute('data-row-id') ?? '', rowIndex: Number(row.getAttribute('aria-rowindex')), inView: b.top >= head - 0.5 && b.bottom <= box.bottom + 0.5 }
      })
    }

    const colIndex = (columnId: string, ids: readonly string[]) => {
      const i = ids.indexOf(columnId)
      if (i < 0) throw new Error(`No column ${columnId}`)
      return i
    }
    const STEP_IDS = ['sequence', 'time', 'tool', 'cost', 'tokens', 'summary'] as const
    const RUN_IDS = ['started', 'title', 'model', 'source', 'wall', 'tokens', 'cost'] as const
    const num = (text: string) => (text === '—' ? -1 : Number(text.replace(/[^0-9.]/g, '')))

    await ctx.step('open the gallery Table section', async () => {
      await page.waitForLoadState('load', { timeout: wait })
      await page.getByTestId('app-name').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate((route) => {
        window.location.hash = route
      }, GALLERY_ROUTE)
      await page.getByTestId('gallery-table').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      await page.getByTestId('gallery-table').evaluate((el) => {
        el.scrollIntoView({ block: 'start' })
      })
      await settle()
      ctx.info('route', await page.evaluate(() => window.location.href))
    })

    await ctx.step('the step table holds 3,120 rows and renders a window of them', async () => {
      const rowcount = await page.locator(`${STEPS} [role="grid"]`).getAttribute('aria-rowcount')
      expectEqual('aria-rowcount', String(rowcount), String(STEP_ROW_COUNT + 1))
      expectEqual('rows readout', await readout('table-steps-count'), STEP_ROW_COUNT.toLocaleString('en-US'))
      const inDom = (await renderedRows(STEPS)).length
      if (inDom < 10 || inDom > 80) throw new Error(`${String(inDom)} step rows in the DOM; a virtual window should hold 10 to 80`)
      const runsInDom = (await renderedRows(RUNS)).length
      expectEqual('runs rendered (not virtual)', String(runsInDom), String(RUN_ROW_COUNT))
      ctx.info('step rows in the DOM at rest', `${String(inDom)} of ${String(STEP_ROW_COUNT)}`)
    })

    await ctx.step('header and row sizes, and numbers align right', async () => {
      const geometry = await page.locator(viewport(STEPS)).evaluate((vp) => {
        const head = vp.querySelector('thead tr')?.getBoundingClientRect().height ?? 0
        const rows = [...vp.querySelectorAll('tr[data-row-id]')].slice(0, 5).map((r) => r.getBoundingClientRect().height)
        return { head, rows }
      })
      if (Math.abs(geometry.head - 28) > 0.5) throw new Error(`header row is ${String(geometry.head)}px, expected 28`)
      for (const h of geometry.rows) if (h < 28 || h > 34) throw new Error(`a step row is ${String(h)}px, outside 28 to 34`)
      ctx.info('step header and row heights', `${geometry.head.toFixed(1)}px, ${geometry.rows.map((h) => h.toFixed(1)).join(' ')}px`)

      // A right-aligned column's header and cells are text-align: right, and the cells' text ends on
      // one x (the cell's right padding), however long the number.
      for (const [frame, columnId, ids] of [
        [STEPS, 'tokens', STEP_IDS],
        [STEPS, 'cost', STEP_IDS],
        [STEPS, 'sequence', STEP_IDS],
        [RUNS, 'tokens', RUN_IDS],
        [RUNS, 'wall', RUN_IDS],
        [RUNS, 'cost', RUN_IDS],
      ] as const) {
        const i = colIndex(columnId, ids)
        const align = await page.locator(viewport(frame)).evaluate(
          (vp, index) => {
            const th = vp.querySelectorAll('thead th')[index]
            const cells = [...vp.querySelectorAll('tr[data-row-id]')].slice(0, 12).map((r) => r.children[index]).filter((c) => c !== undefined)
            const ends = cells.map((c) => {
              const range = document.createRange()
              range.selectNodeContents(c)
              const rects = [...range.getClientRects()]
              const textRight = Math.max(...rects.map((r) => r.right))
              return Math.round((c.getBoundingClientRect().right - textRight) * 10) / 10
            })
            return {
              th: th === undefined ? 'none' : getComputedStyle(th).textAlign,
              cells: [...new Set(cells.map((c) => getComputedStyle(c).textAlign))],
              ends: [...new Set(ends)],
            }
          },
          i,
        )
        expectEqual(`${frame} ${columnId} header align`, align.th, 'right')
        expectEqual(`${frame} ${columnId} cell align`, align.cells.join(','), 'right')
        if (align.ends.length !== 1 || Math.abs((align.ends[0] ?? 0) - 10) > 1) {
          throw new Error(`${frame} ${columnId}: cell text ends ${align.ends.join(', ')}px from the right edge; expected one value, 10 (the padding)`)
        }
      }
      ctx.info('right-aligned columns', 'steps #, est. $, tokens; runs WALL, TOKENS, EST.$: header and cells right, text 10px from each cell edge')
    })

    await ctx.step('screenshot the runs and step tables at rest', async () => {
      await ctx.screenshot('table-1-at-rest')
    })

    const scrollable = await page.locator(viewport(STEPS)).evaluate((vp) => vp.scrollHeight - vp.clientHeight)

    /** Start an in-page recorder: rAF frame times, gap frames (rows not covering the viewport), long tasks. */
    async function startRecorder(): Promise<void> {
      await page.locator(viewport(STEPS)).evaluate((vp) => {
        const state = { times: [] as number[], gaps: 0, maxRows: 0, longTasks: 0, stop: false }
        const w = window as unknown as Record<string, unknown>
        w['__tableRec'] = state
        try {
          const po = new PerformanceObserver((list) => {
            state.longTasks += list.getEntries().length
          })
          po.observe({ type: 'longtask', buffered: false })
          w['__tableRecPo'] = po
        } catch {
          // No long task timing in this engine.
        }
        const tick = (t: number) => {
          if (state.stop) return
          state.times.push(t)
          const box = vp.getBoundingClientRect()
          const head = vp.querySelector('thead th')?.getBoundingClientRect().bottom ?? box.top
          const rows = vp.querySelectorAll('tr[data-row-id]')
          state.maxRows = Math.max(state.maxRows, rows.length)
          const first = rows[0]?.getBoundingClientRect()
          const last = rows[rows.length - 1]?.getBoundingClientRect()
          const covered = first !== undefined && last !== undefined && first.top <= head + 0.5 && (last.bottom >= box.bottom - 0.5 || vp.scrollTop >= vp.scrollHeight - vp.clientHeight - 1)
          if (!covered) state.gaps += 1
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
    }

    async function stopRecorder(): Promise<ScrollRun> {
      return page.locator(viewport(STEPS)).evaluate((vp) => {
        const w = window as unknown as Record<string, unknown>
        const state = w['__tableRec'] as { times: number[]; gaps: number; maxRows: number; longTasks: number; stop: boolean }
        state.stop = true
        ;(w['__tableRecPo'] as PerformanceObserver | undefined)?.disconnect()
        const deltas = state.times.slice(1).map((t, i) => t - (state.times[i] ?? t))
        const sorted = [...deltas].sort((a, b) => a - b)
        const ms = (state.times[state.times.length - 1] ?? 0) - (state.times[0] ?? 0)
        return {
          frames: deltas.length,
          ms: Math.round(ms),
          fps: Math.round((deltas.length / ms) * 1000 * 10) / 10,
          slowest: Math.round(Math.max(...deltas) * 10) / 10,
          p95: Math.round((sorted[Math.floor(sorted.length * 0.95)] ?? 0) * 10) / 10,
          over20: deltas.filter((d) => d > 20).length,
          gapFrames: state.gaps,
          longTasks: state.longTasks,
          reachedBottom: vp.scrollTop >= vp.scrollHeight - vp.clientHeight - 1,
          maxRowsInDom: state.maxRows,
        }
      })
    }

    function report(name: string, run: ScrollRun): void {
      ctx.timing(`${name}: slowest frame`, run.slowest)
      ctx.info(
        name,
        `${String(run.fps)} fps over ${String(run.frames)} frames in ${String(run.ms)} ms; slowest frame ${String(run.slowest)} ms, p95 ${String(run.p95)} ms, ${String(run.over20)} frames over 20 ms; ${String(run.gapFrames)} frames with a blank gap; ${String(run.longTasks)} long tasks; at most ${String(run.maxRowsInDom)} rows in the DOM`,
      )
      if (!run.reachedBottom) throw new Error(`${name} stopped short of the bottom`)
      if (run.gapFrames > 0) throw new Error(`${name}: ${String(run.gapFrames)} frames showed a blank gap in the rows`)
      if (run.fps < MIN_FPS) throw new Error(`${name}: ${String(run.fps)} fps, under the ${String(MIN_FPS)} fps floor`)
      if (run.slowest > MAX_FRAME_MS) throw new Error(`${name}: slowest frame ${String(run.slowest)} ms, over ${String(MAX_FRAME_MS)} ms`)
    }

    await ctx.step('scroll 3,120 rows top to bottom with the mouse wheel', async () => {
      await setScrollTop(STEPS, 0)
      const box = await page.locator(viewport(STEPS)).boundingBox()
      if (box === null) throw new Error('The step table has no box')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      const pageScroll = () =>
        page.evaluate(() => `window ${String(window.scrollY)}, route ${String(document.querySelector('[data-testid="route-gallery"]')?.scrollTop ?? -1)}`)
      const pageBefore = await pageScroll()
      await startRecorder()
      // Real wheel input, a notch-sized step at a time, as fast as CDP delivers it.
      const delta = 300
      for (let i = 0; i < Math.ceil(scrollable / delta) + 20; i += 1) {
        await page.mouse.wheel(0, delta)
        if (i % 20 === 19) {
          const top = await page.locator(viewport(STEPS)).evaluate((vp) => vp.scrollTop)
          if (top >= scrollable - 1) break
        }
      }
      for (let i = 0; i < 60; i += 1) {
        const top = await page.locator(viewport(STEPS)).evaluate((vp) => vp.scrollTop)
        if (top >= scrollable - 1) break
        await page.mouse.wheel(0, delta)
        await settle()
      }
      await settle()
      report('wheel scroll', await stopRecorder())
      // The wheel kept going at the bottom; the screen around the table must not have moved.
      expectEqual('page scroll after wheeling past the end', await pageScroll(), pageBefore)
      ctx.info('page scroll held', pageBefore)
    })

    await ctx.step('the bottom shows the last row under the sticky header', async () => {
      const head = await page.locator(viewport(STEPS)).evaluate((vp) => {
        const v = vp.getBoundingClientRect().top
        const h = vp.querySelector('thead th')?.getBoundingClientRect().top ?? -1
        return Math.round(h - v)
      })
      expectEqual('header offset from the viewport top at the bottom', String(head), '0')
      const rows = await visibleRows(STEPS)
      const last = rows[rows.length - 1]
      expectEqual('last visible row', String(last?.rowIndex), String(STEP_ROW_COUNT + 1))
      expectEqual('last visible row id', String(last?.id), String(steps[steps.length - 1]?.id))
      await page.locator(STEPS).evaluate((el) => {
        el.scrollIntoView({ block: 'end' })
      })
      await settle()
      await ctx.screenshot('table-2-steps-bottom')
      ctx.info('at the bottom', `rows ${String(rows[0]?.rowIndex)} to ${String(last?.rowIndex)} visible, header pinned`)
    })

    await ctx.step('fling 3,120 rows top to bottom in four seconds', async () => {
      await setScrollTop(STEPS, 0)
      await startRecorder()
      await page.locator(viewport(STEPS)).evaluate(
        (vp, total) =>
          new Promise<void>((done) => {
            const start = performance.now()
            const step = (t: number) => {
              const k = Math.min(1, (t - start) / 4000)
              vp.scrollTop = Math.round(total * k)
              if (k < 1) requestAnimationFrame(step)
              else done()
            }
            requestAnimationFrame(step)
          }),
        scrollable,
      )
      await settle()
      report('fling scroll', await stopRecorder())
    })

    await ctx.step('a header click sorts all rows, a second reverses, and the header shows it', async () => {
      await setScrollTop(STEPS, 0)
      const tokens = colIndex('tokens', STEP_IDS)
      const maxTokens = Math.max(...steps.map((s) => s.tokens ?? -1))
      const button = page.locator(`${header(STEPS, 'tokens')} button`)

      const t0 = Date.now()
      await button.click()
      await settle()
      const sortMs = Date.now() - t0
      expectEqual('aria-sort after one click', String(await page.locator(header(STEPS, 'tokens')).getAttribute('aria-sort')), 'descending')
      expectEqual('header mark', String(await page.locator(`${header(STEPS, 'tokens')} [data-slot="sort-mark"]`).textContent()), '↓')
      expectEqual('sort readout', await readout('table-steps-sort'), 'tokens desc')
      const desc = await visibleRows(STEPS)
      expectEqual('top row tokens, descending', String(num(desc[0]?.cells[tokens] ?? '')), String(maxTokens))
      const descValues = desc.map((r) => num(r.cells[tokens] ?? ''))
      if (descValues.some((v, i) => i > 0 && v > (descValues[i - 1] ?? v))) throw new Error(`visible tokens not descending: ${descValues.join(' ')}`)
      await ctx.screenshot('table-3-steps-sorted-tokens-desc')

      await button.click()
      await settle()
      expectEqual('aria-sort after two clicks', String(await page.locator(header(STEPS, 'tokens')).getAttribute('aria-sort')), 'ascending')
      expectEqual('header mark', String(await page.locator(`${header(STEPS, 'tokens')} [data-slot="sort-mark"]`).textContent()), '↑')
      const asc = await visibleRows(STEPS)
      // Waits have no tokens and sort first ascending.
      expectEqual('top row tokens, ascending', String(asc[0]?.cells[tokens]), '—')
      expectEqual('top row tone, ascending', String(await page.locator(`${STEPS} tr[data-row-id="${String(asc[0]?.id)}"]`).getAttribute('data-tone')), 'wait')

      // The bottom of the ascending sort is the largest: the sort covers every row, not the window.
      await setScrollTop(STEPS, scrollable)
      const bottom = await visibleRows(STEPS)
      expectEqual('bottom row tokens, ascending', String(num(bottom[bottom.length - 1]?.cells[tokens] ?? '')), String(maxTokens))

      // Back to step order: `#` sorts descending first (a number), so click it twice.
      await page.locator(`${header(STEPS, 'sequence')} button`).click()
      await page.locator(`${header(STEPS, 'sequence')} button`).click()
      await setScrollTop(STEPS, 0)
      expectEqual('sort readout', await readout('table-steps-sort'), 'sequence asc')
      expectEqual('tokens header after another column sorts', String(await page.locator(header(STEPS, 'tokens')).getAttribute('aria-sort')), 'none')
      ctx.timing('sort 3,120 rows: click to paint', sortMs)
    })

    await ctx.step('the runs table sorts under its caller, and TITLE has no sort', async () => {
      const wall = colIndex('wall', RUN_IDS)
      const toSeconds = (t: string) => {
        const m = /(?:(\d+)h )?(?:(\d+)m)?(?: ?(\d+)s)?/.exec(t)
        return Number(m?.[1] ?? 0) * 3600 + Number(m?.[2] ?? 0) * 60 + Number(m?.[3] ?? 0)
      }
      expectEqual('initial sort', await readout('table-runs-sort'), 'started desc')
      expectEqual('STARTED aria-sort', String(await page.locator(header(RUNS, 'started')).getAttribute('aria-sort')), 'descending')
      expectEqual('TITLE sort button', String(await page.locator(`${header(RUNS, 'title')} button`).count()), '0')
      await page.locator(`${header(RUNS, 'wall')} button`).click()
      await settle()
      expectEqual('sort readout', await readout('table-runs-sort'), 'wall desc')
      const rows = (await renderedRows(RUNS)).map((r) => toSeconds(r.cells[wall] ?? ''))
      if (rows.some((v, i) => i > 0 && v > (rows[i - 1] ?? v))) throw new Error(`WALL not descending: ${rows.slice(0, 10).join(' ')}`)
      await page.locator(`${header(RUNS, 'wall')} button`).click()
      await settle()
      expectEqual('sort readout', await readout('table-runs-sort'), 'wall asc')
      await page.locator(`${header(RUNS, 'started')} button`).click()
      await settle()
      expectEqual('sort readout', await readout('table-runs-sort'), 'started desc')
      ctx.info('runs sort', 'WALL desc, WALL asc, STARTED desc, each in the header and the readout')
    })

    await ctx.step('a real hover lights a row and reports it', async () => {
      const row = page.locator(`${RUNS} tr[data-row-id="run-3"]`)
      await row.hover()
      await settle()
      const bg = await row.evaluate((el) => getComputedStyle(el).backgroundColor)
      expectEqual('hovered row fill', bg, rgb('--rx-bg-hover'))
      expectEqual('hovered readout', await readout('table-runs-hovered'), 'run-3')
      const selected = await page.locator(`${RUNS} tr[aria-selected="true"]`).evaluate((el) => ({
        id: el.getAttribute('data-row-id'),
        bg: getComputedStyle(el).backgroundColor,
        accent: getComputedStyle(el.children[0] ?? el).boxShadow,
      }))
      expectEqual('selected run', String(selected.id), 'run-1')
      expectEqual('selected fill', selected.bg, rgb('--rx-bg-hover'))
      if (!selected.accent.includes('rgb(255, 255, 255)') || !selected.accent.includes('2px 0px 0px')) {
        throw new Error(`selected accent is ${selected.accent}, expected a 2px white inset on the left`)
      }
      await ctx.screenshot('table-4-runs-hover')
      await page.mouse.move(4, 120)
      await settle()
      expectEqual('hovered readout after leaving', await readout('table-runs-hovered'), 'none')
    })

    await ctx.step('arrow keys move the selected row and Enter fires the row action', async () => {
      await setScrollTop(STEPS, 0)
      const grid = page.locator(`${STEPS} [role="grid"]`)
      await grid.focus()
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('ArrowDown')
      await settle()
      let sel = await selectedRow(STEPS)
      expectEqual('after three ArrowDown', String(sel?.rowIndex), '4')
      await page.keyboard.press('ArrowUp')
      await settle()
      sel = await selectedRow(STEPS)
      expectEqual('after ArrowUp', String(sel?.rowIndex), '3')
      const before = Number(await readout('table-steps-open-count'))
      await page.keyboard.press('Enter')
      await settle()
      expectEqual('row actions after Enter', await readout('table-steps-open-count'), String(before + 1))
      expectEqual('opened row', await readout('table-steps-opened'), String(sel?.id))
      const ring = await page.locator(viewport(STEPS)).evaluate((el) => {
        const s = getComputedStyle(el)
        return `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`
      })
      ctx.info('focus ring on the step table', ring)
      // Beside the ring, the selected row's white accent widens to 4px so 2px of it still shows.
      const accent = await page.locator(`${STEPS} tr[aria-selected="true"] > td`).first().evaluate((el) => getComputedStyle(el).boxShadow)
      if (!accent.includes('rgb(255, 255, 255)') || !accent.includes('4px 0px 0px')) throw new Error(`focused selection accent is ${accent}, expected a 4px white inset`)
      await ctx.screenshot('table-5-steps-keyboard-selected')

      await page.keyboard.press('End')
      await settle()
      await settle()
      sel = await selectedRow(STEPS)
      expectEqual('after End', String(sel?.rowIndex), String(STEP_ROW_COUNT + 1))
      if (sel?.inView !== true) throw new Error('End selected the last row but left it out of view')
      for (let i = 0; i < 3; i += 1) await page.keyboard.press('PageUp')
      await settle()
      sel = await selectedRow(STEPS)
      if (sel === null || sel.rowIndex >= STEP_ROW_COUNT + 1 || !sel.inView) throw new Error(`PageUp left the selection at ${JSON.stringify(sel)}`)
      const afterPage = sel.rowIndex
      await page.keyboard.press('Home')
      await settle()
      await settle()
      sel = await selectedRow(STEPS)
      expectEqual('after Home', String(sel?.rowIndex), '2')
      if (sel?.inView !== true) throw new Error('Home selected the first row but left it out of view')
      await page.keyboard.press('Enter')
      await settle()
      expectEqual('opened row after Home, Enter', await readout('table-steps-opened'), String(steps[0]?.id))
      ctx.info('keyboard', `Down x3 row 3, Up row 2, Enter opened it; End row ${String(STEP_ROW_COUNT)} in view; PageUp x3 row ${String(afterPage - 1)}; Home row 1; Enter opened ${String(steps[0]?.id)}`)
    })

    await ctx.step('a wait row is red text with no dot', async () => {
      const firstWait = steps.findIndex((s) => s.kind === 'wait')
      await setScrollTop(STEPS, Math.max(0, firstWait * 30 - 60))
      const waitRow = page.locator(`${STEPS} tr[data-tone="wait"]`).first()
      await waitRow.waitFor({ state: 'attached', timeout: wait })
      const look = await waitRow.evaluate((el) => ({ color: getComputedStyle(el.children[2] ?? el).color, dots: el.querySelectorAll('.rounded-full').length, tool: el.children[2]?.textContent }))
      expectEqual('wait text color', look.color, rgb('--rx-wait'))
      expectEqual('dots in a wait row', String(look.dots), '0')
      expectEqual('wait tool text', String(look.tool), '– – Wait')
      await ctx.screenshot('table-6-steps-wait-row')
    })

    await ctx.step('loading, empty and error states', async () => {
      await page.getByTestId('table-loading').evaluate((el) => {
        el.scrollIntoView({ block: 'center' })
      })
      await settle()
      const loading = await page.locator('[data-testid="table-loading"] [data-slot="table-loading-row"]').count()
      if (loading < 6 || loading > 8) throw new Error(`${String(loading)} loading rows, expected 6 to 8`)
      const empty = await page.locator('[data-testid="table-empty"] [data-slot="table-empty"]').evaluate((el) => ({
        text: el.textContent,
        color: getComputedStyle(el).color,
        align: getComputedStyle(el).justifyContent,
      }))
      expectEqual('empty message', String(empty.text), 'No steps in this run.')
      expectEqual('empty color', empty.color, rgb('--rx-fg-dim'))
      const alert = await page.locator('[data-testid="table-error"] [role="alert"]').evaluate((el) => ({ color: getComputedStyle(el).color, border: getComputedStyle(el).borderTopColor }))
      expectEqual('error text', alert.color, rgb('--rx-bad'))
      expectEqual('error border', alert.border, rgb('--rx-bad'))
      await ctx.screenshot('table-7-states')
      ctx.info('states', `${String(loading)} loading rows; empty message centered in fg-dim; error bar red`)
    })
  },
})
