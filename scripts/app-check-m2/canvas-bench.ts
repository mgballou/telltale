/// <reference lib="dom" />
// `canvas-bench`: RendererCore in the built app's WebView2, on the checks-only route
// `#/canvas-bench` and its generated dots. Nothing here reads your logs.
//
//   node scripts/app-check.mjs canvas-bench
//
// 1. Draws 1,070 and then 10,000 dots and plays the bench's fixed sequence
//    (full view, snap, Esc, snap, source fade, deep zoom). Per phase it prints frames per second,
//    the frame p95 and the JS draw time, beside the GPU's feature status from SystemInfo.getInfo,
//    so a number from a software renderer says so. Everything lands in bench.json too.
// 2. Counts requestAnimationFrame calls over two idle seconds, at rest and with a dot hovered:
//    each count must be zero.
// 3. Resizes the OS window, collapses the field to 0 x 0 and back, and shows a field that mounted
//    while hidden: every camera stays finite, every backing store matches its CSS size times the
//    pixel ratio, and the page throws nothing.
// It also points at a dot and reads back the hovered id: the hit grid in the real webview.

import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BENCH_PHASES, BENCH_RUN_COUNTS, BENCH_TEST_IDS, CANVAS_BENCH_ROUTE } from '../../apps/runs/src/routes/canvas-bench-ids.ts'
import type { BenchResult, BenchState } from '../../apps/runs/src/routes/canvas-bench-ids.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'

const IDLE_MS = 2000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const isNum = (v: unknown): v is number => typeof v === 'number'
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseState(text: string | null): BenchState | null {
  if (text === null || text === '') return null
  const raw: unknown = JSON.parse(text)
  if (!isObj(raw) || !isObj(raw['camera'])) return null
  for (const key of ['runs', 'width', 'height', 'dpr', 'backingWidth', 'backingHeight', 'frames']) {
    if (!isNum(raw[key])) return null
  }
  // Validated field by field above; JSON gives null for NaN, which `finiteCamera` then refuses.
  return raw as unknown as BenchState
}

function parseResult(text: string | null): BenchResult | null {
  if (text === null || text === '') return null
  const raw: unknown = JSON.parse(text)
  if (!isObj(raw) || !Array.isArray(raw['phases']) || !isNum(raw['runs'])) return null
  return raw as unknown as BenchResult
}

/** JSON writes NaN and Infinity as null, so a camera that went bad arrives as null here. */
function finiteCamera(state: BenchState): boolean {
  const { x, y, s } = state.camera
  return isNum(x) && isNum(y) && isNum(s) && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(s) && s > 0
}

const cameraText = (state: BenchState): string =>
  `x ${String(state.camera.x)}, y ${String(state.camera.y)}, s ${String(state.camera.s)}`

/** The backing store is the CSS size times the pixel ratio, rounded. */
function backingMatches(state: BenchState): boolean {
  return state.backingWidth === Math.round(state.width * state.dpr) && state.backingHeight === Math.round(state.height * state.dpr)
}

async function readState(ctx: CheckContext, testId: string): Promise<BenchState | null> {
  return parseState(await ctx.page.getByTestId(testId).getAttribute('data-state'))
}

/** Polls a field's resting state until `ok` accepts it. */
async function waitState(ctx: CheckContext, testId: string, what: string, ok: (s: BenchState) => boolean, timeoutMs = 10_000): Promise<BenchState> {
  const deadline = Date.now() + timeoutMs
  let last: BenchState | null = null
  for (;;) {
    last = await readState(ctx, testId)
    if (last !== null && ok(last)) return last
    if (Date.now() > deadline) throw new Error(`${what}: never came; last state ${JSON.stringify(last)}`)
    await sleep(50)
  }
}

/** Waits until the frame count holds still for `quietMs`: the field is at rest. */
async function waitRest(ctx: CheckContext, testId: string, quietMs = 400): Promise<BenchState> {
  let last = await waitState(ctx, testId, 'a state', () => true)
  let since = Date.now()
  const deadline = Date.now() + 15_000
  for (;;) {
    await sleep(100)
    const now = await readState(ctx, testId)
    if (now === null) continue
    if (now.frames !== last.frames) {
      last = now
      since = Date.now()
    } else if (Date.now() - since >= quietMs) {
      return now
    }
    if (Date.now() > deadline) throw new Error(`The field never came to rest (${String(now.frames)} frames)`)
  }
}

/** requestAnimationFrame calls the page makes over `ms`, counted by a wrapper in the page's own world. */
async function countFrameAsks(ctx: CheckContext, ms: number): Promise<number> {
  return ctx.page.evaluate(async (wait) => {
    const original = window.requestAnimationFrame
    let asks = 0
    window.requestAnimationFrame = (callback) => {
      asks += 1
      return original.call(window, callback)
    }
    await new Promise((resolve) => setTimeout(resolve, wait))
    window.requestAnimationFrame = original
    return asks
  }, ms)
}

/**
 * The webview's own frame cadence: a second of requestAnimationFrame callbacks that draw nothing.
 * A phase that matches it is bound by the display, not by the drawing.
 */
async function emptyCadence(ctx: CheckContext): Promise<{ fps: number; p95: number }> {
  return ctx.page.evaluate(
    () =>
      new Promise<{ fps: number; p95: number }>((resolve) => {
        const stamps: number[] = []
        const tick = (now: number): void => {
          stamps.push(now)
          if (now - (stamps[0] ?? now) < 1000) {
            window.requestAnimationFrame(tick)
            return
          }
          const gaps = stamps.slice(1).map((t, i) => t - (stamps[i] ?? t)).slice(2)
          const avg = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)
          const sorted = [...gaps].sort((a, b) => a - b)
          resolve({ fps: Math.round(1000 / avg), p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0 })
        }
        window.requestAnimationFrame(tick)
      }),
  )
}

interface Gpu {
  readonly line: string
  readonly onGpu: boolean
  readonly raw: unknown
}

/** SystemInfo.getInfo over the browser's DevTools session: the GPU and what it accelerates. */
export async function gpuInfo(ctx: CheckContext): Promise<Gpu> {
  const browser = ctx.page.context().browser()
  if (browser === null) throw new Error('No browser behind the page')
  const cdp = await browser.newBrowserCDPSession()
  const info = await cdp.send('SystemInfo.getInfo')
  await cdp.detach().catch(() => undefined)
  // The first device is the one Chromium uses; Windows also lists its Basic Render Driver as a
  // second adapter on a machine with a real GPU, so only the first one decides.
  const names = info.gpu.devices.map((d) => d.deviceString || `${String(d.vendorId)}:${String(d.deviceId)}`)
  const active = names[0] ?? 'no device'
  const aux: Record<string, unknown> = isObj(info.gpu.auxAttributes) ? info.gpu.auxAttributes : {}
  const status: Record<string, unknown> = isObj(info.gpu.featureStatus) ? info.gpu.featureStatus : {}
  const keys = ['2d_canvas', 'gpu_compositing', 'rasterization', 'skia_graphite']
  const features = keys.map((k) => `${k} ${String(status[k] ?? 'unknown')}`).join(' · ')
  const software = /swiftshader|basic render|llvmpipe|software/i.test(active)
  const onGpu = String(status['2d_canvas'] ?? '').startsWith('enabled') && !software
  const verdict = onGpu ? 'Canvas 2D drew on the GPU' : 'Canvas 2D drew in SOFTWARE: these frame rates are a floor'
  const display = typeof aux['displayType'] === 'string' ? ` (${aux['displayType']})` : ''
  return { line: `${active}${display} · ${features} · ${verdict}`, onGpu, raw: info.gpu }
}

/** Resizes runs.exe's main window to `width` x `height` device px; returns the outer size Windows gave it. */
function resizeWindow(pid: number, width: number, height: number): { width: number; height: number } {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class RunsWin {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hh, bool repaint);
}
"@
$h = (Get-Process -Id ${String(pid)}).MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "runs.exe has no main window" }
$r = New-Object RunsWin+Rect
[void][RunsWin]::GetWindowRect($h, [ref]$r)
if (${String(width)} -gt 0) { [void][RunsWin]::MoveWindow($h, $r.Left, $r.Top, ${String(width)}, ${String(height)}, $true) }
[void][RunsWin]::GetWindowRect($h, [ref]$r)
"$($r.Right - $r.Left) $($r.Bottom - $r.Top)"`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
  const match = /(\d+) (\d+)\s*$/.exec(result.stdout.trim())
  if (result.status !== 0 || match === null) throw new Error(`Resizing the window failed: ${result.stderr.trim() || result.stdout.trim()}`)
  return { width: Number(match[1]), height: Number(match[2]) }
}

async function openBench(ctx: CheckContext): Promise<void> {
  let last = ''
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await ctx.page.waitForLoadState('load')
      await ctx.page.evaluate((route) => {
        window.location.hash = route
      }, CANVAS_BENCH_ROUTE)
      await ctx.page.getByTestId(BENCH_TEST_IDS.root).waitFor({ timeout: 10_000 })
      await waitState(ctx, BENCH_TEST_IDS.state, 'the first state', (s) => s.width > 0)
      return
    } catch (thrown) {
      last = thrown instanceof Error ? thrown.message : String(thrown)
      await sleep(1000)
    }
  }
  throw new Error(`The bench route never drew: ${last}`)
}

const fmt = (n: number): string => n.toLocaleString('en-US')

export default defineCheck({
  description: 'RendererCore draws 1,070 and 10,000 generated dots, plays the galaxy bench, idles at zero frames, and survives resizes and a 0 x 0 canvas.',
  async run(ctx) {
    const { page } = ctx
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`)
    })
    const noErrors = (when: string): void => {
      if (errors.length > 0) throw new Error(`${String(errors.length)} page error(s) ${when}: ${errors.slice(0, 3).join(' | ')}`)
    }

    await ctx.step('open the bench route', () => openBench(ctx))
    const gpu = await ctx.step('read the GPU over SystemInfo.getInfo', () => gpuInfo(ctx))
    ctx.info('GPU', gpu.line)
    const first = await waitRest(ctx, BENCH_TEST_IDS.state)
    ctx.info('field', `${String(first.width)}x${String(first.height)} CSS px at devicePixelRatio ${String(first.dpr)}, backing ${String(first.backingWidth)}x${String(first.backingHeight)}`)

    const idle: Record<string, number> = {}
    const idleStep = async (label: string): Promise<void> => {
      await ctx.step(`no animation frames over ${String(IDLE_MS / 1000)} idle seconds: ${label}`, async () => {
        await waitRest(ctx, BENCH_TEST_IDS.state)
        const asks = await countFrameAsks(ctx, IDLE_MS)
        idle[label] = asks
        ctx.info(`idle requestAnimationFrame calls, ${label}`, String(asks))
        if (asks !== 0) throw new Error(`The page asked for ${String(asks)} animation frames while nothing moved`)
      })
    }
    await idleStep('1,070 at rest after mount')
    const cadence = await ctx.step('measure the webview frame rate with nothing drawn', () => emptyCadence(ctx))
    ctx.info('empty requestAnimationFrame cadence', `${String(cadence.fps)} fps · frame p95 ${cadence.p95.toFixed(1)} ms (the ceiling for every phase below)`)

    const results: BenchResult[] = []
    for (const count of BENCH_RUN_COUNTS) {
      const result = await ctx.step(`bench ${fmt(count)} dots`, async () => {
        await page.getByTestId(BENCH_TEST_IDS.runs(count)).locator('button').click()
        await waitState(ctx, BENCH_TEST_IDS.state, `${fmt(count)} runs on the field`, (s) => s.runs === count && s.width > 0)
        await waitRest(ctx, BENCH_TEST_IDS.state)
        await page.getByTestId(BENCH_TEST_IDS.run).locator('button').click()
        const expectedMs = BENCH_PHASES.reduce((sum, p) => sum + p.ms, 0)
        const deadline = Date.now() + expectedMs + 30_000
        for (;;) {
          const done = parseResult(await page.getByTestId(BENCH_TEST_IDS.result).getAttribute('data-result', { timeout: 1000 }).catch(() => null))
          if (done !== null && done.runs === count) return done
          if (Date.now() > deadline) throw new Error('The bench never finished')
          await sleep(200)
        }
      })
      results.push(result)
      for (const p of result.phases) {
        ctx.info(
          `${fmt(count)} · ${p.phase}`,
          `${String(p.fps)} fps · frame p95 ${p.frameP95Ms.toFixed(1)} ms · JS draw ${p.drawAvgMs.toFixed(2)} ms (p95 ${p.drawP95Ms.toFixed(2)}) · ${fmt(p.onScreen)} on screen · ${String(p.frames)} frames`,
        )
      }
      // The sequence ends deep in billing-api with the rings on.
      await waitRest(ctx, BENCH_TEST_IDS.state)
      await ctx.screenshot(`canvas-bench-${String(count)}-deep-zoom`)
      await ctx.step(`Esc back to the full view at ${fmt(count)}`, async () => {
        const before = await waitRest(ctx, BENCH_TEST_IDS.state)
        await page.mouse.move(5, 5)
        await page.keyboard.press('Escape')
        const after = await waitState(ctx, BENCH_TEST_IDS.state, 'the full view', (s) => s.frames > before.frames && s.camera.s < before.camera.s)
        if (!finiteCamera(after)) throw new Error(`Camera after Esc: ${cameraText(after)}`)
        await waitRest(ctx, BENCH_TEST_IDS.state)
      })
      await ctx.screenshot(`canvas-bench-${String(count)}-full`)
      await idleStep(`${fmt(count)} at rest after the bench`)
    }
    noErrors('during the benches')

    await ctx.step('pointing at a dot hovers it, and only it', async () => {
      const rest = await waitRest(ctx, BENCH_TEST_IDS.state)
      if (rest.probe === null) throw new Error('No dot on screen to point at')
      const probe = rest.probe
      await page.mouse.move(probe.clientX, probe.clientY)
      const hovered = await waitState(ctx, BENCH_TEST_IDS.state, `hover on ${probe.id}`, (s) => s.hovered !== null && s.frames > rest.frames)
      if (hovered.hovered !== probe.id) throw new Error(`Pointed at ${probe.id}, the field hovered ${String(hovered.hovered)}`)
      const label = await page.getByTestId(BENCH_TEST_IDS.hovered).textContent()
      if (label !== probe.id) throw new Error(`React heard ${String(label)}, expected ${probe.id}`)
      ctx.info('hovered', `${probe.id} at (${probe.clientX.toFixed(1)}, ${probe.clientY.toFixed(1)})`)
      await ctx.screenshot('canvas-bench-hover')
    })
    await idleStep('a dot hovered, pointer still')
    await ctx.step('leaving the field clears the hover', async () => {
      await page.mouse.move(5, 5)
      await waitState(ctx, BENCH_TEST_IDS.state, 'no hover', (s) => s.hovered === null)
    })

    await ctx.step('the wheel zooms about the pointer, F snaps, Esc returns', async () => {
      const full = await waitRest(ctx, BENCH_TEST_IDS.state)
      const box = await page.getByTestId(BENCH_TEST_IDS.canvas).boundingBox()
      if (box === null) throw new Error('The canvas has no box')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.wheel(0, -300)
      const zoomed = await waitState(ctx, BENCH_TEST_IDS.state, 'a wheel zoom', (s) => s.camera.s > full.camera.s)
      const ratio = zoomed.camera.s / full.camera.s
      if (Math.abs(ratio - Math.exp(300 * 0.0015)) > 0.01) throw new Error(`One wheel notch of -300 scaled by ${ratio.toFixed(4)}, expected ${Math.exp(0.45).toFixed(4)}`)
      await waitRest(ctx, BENCH_TEST_IDS.state)
      await page.keyboard.press('f')
      const snapped = await waitState(ctx, BENCH_TEST_IDS.state, 'an F snap', (s) => s.frames > zoomed.frames && s.camera.s !== zoomed.camera.s)
      if (!finiteCamera(snapped)) throw new Error(`Camera after F: ${cameraText(snapped)}`)
      await waitRest(ctx, BENCH_TEST_IDS.state)
      await ctx.screenshot('canvas-bench-snap')
      await page.mouse.move(5, 5)
      await page.keyboard.press('Escape')
      const back = await waitState(ctx, BENCH_TEST_IDS.state, 'the full view again', (s) => Math.abs(s.camera.s - full.camera.s) < 1e-9)
      ctx.info('camera', `full s ${full.camera.s.toFixed(4)} -> wheel ${zoomed.camera.s.toFixed(4)} (x${ratio.toFixed(4)}) -> F ${snapped.camera.s.toFixed(4)} -> Esc ${back.camera.s.toFixed(4)}`)
    })

    await ctx.step('resizing the window keeps the camera finite and the backing store sized', async () => {
      const start = resizeWindow(ctx.pid, 0, 0)
      ctx.info('window before resizing', `${String(start.width)}x${String(start.height)} device px`)
      const sizes: [number, number][] = [
        [Math.round(start.width * 0.8), Math.round(start.height * 0.8)],
        // Far below tauri.conf.json's 960 x 640 minimum, which MoveWindow does not enforce:
        // the field gets a width and no height.
        [200, 150],
        [Math.round(start.width * 1.15), Math.round(start.height * 1.1)],
      ]
      const seen: string[] = []
      for (const [i, [w, h]] of sizes.entries()) {
        const before = await waitRest(ctx, BENCH_TEST_IDS.state)
        const got = resizeWindow(ctx.pid, w, h)
        const after = await waitState(
          ctx,
          BENCH_TEST_IDS.state,
          `the field at window ${String(got.width)}x${String(got.height)}`,
          (s) => s.width !== before.width || s.height !== before.height,
          5000,
        ).catch(() => waitRest(ctx, BENCH_TEST_IDS.state))
        const rest = await waitRest(ctx, BENCH_TEST_IDS.state)
        if (!finiteCamera(rest)) throw new Error(`Camera after a resize to ${String(got.width)}x${String(got.height)}: ${cameraText(rest)}`)
        if (!backingMatches(rest)) throw new Error(`Backing ${String(rest.backingWidth)}x${String(rest.backingHeight)} for ${String(rest.width)}x${String(rest.height)} at ${String(rest.dpr)}`)
        seen.push(`asked ${String(w)}x${String(h)}, got ${String(got.width)}x${String(got.height)} -> field ${String(after.width)}x${String(after.height)}, s ${rest.camera.s.toFixed(4)}`)
        await ctx.screenshot(`canvas-bench-resize-${String(i + 1)}`)
      }
      // A drag across many sizes in quick succession, as a person resizing by the edge does.
      for (let k = 0; k < 12; k += 1) {
        resizeWindow(ctx.pid, start.width - 40 * k, start.height - 25 * k)
      }
      resizeWindow(ctx.pid, start.width, start.height)
      const back = await waitRest(ctx, BENCH_TEST_IDS.state)
      if (!finiteCamera(back) || !backingMatches(back)) throw new Error(`After the drag: ${JSON.stringify(back)}`)
      seen.push(`back to ${String(start.width)}x${String(start.height)} -> field ${String(back.width)}x${String(back.height)}`)
      for (const line of seen) ctx.info('resize', line)
      noErrors('while resizing')
    })

    await ctx.step('a field collapsed to 0 x 0 keeps its camera and draws again when restored', async () => {
      const before = await waitRest(ctx, BENCH_TEST_IDS.state)
      await page.getByTestId(BENCH_TEST_IDS.collapse).locator('button').click()
      const zero = await waitState(ctx, BENCH_TEST_IDS.state, 'a 0 x 0 field', (s) => s.width === 0 && s.height === 0)
      if (!finiteCamera(zero)) throw new Error(`Camera at 0 x 0: ${cameraText(zero)}`)
      if (zero.backingWidth !== 0 || zero.backingHeight !== 0) throw new Error(`Backing at 0 x 0: ${String(zero.backingWidth)}x${String(zero.backingHeight)}`)
      const asks = await countFrameAsks(ctx, 500)
      if (asks !== 0) throw new Error(`A 0 x 0 field asked for ${String(asks)} frames`)
      await page.getByTestId(BENCH_TEST_IDS.collapse).locator('button').click()
      const back = await waitState(ctx, BENCH_TEST_IDS.state, 'the field restored', (s) => s.width === before.width && s.height === before.height && s.frames > zero.frames)
      if (!finiteCamera(back) || !backingMatches(back)) throw new Error(`Restored: ${JSON.stringify(back)}`)
      ctx.info('collapse', `0x0 with s ${zero.camera.s.toFixed(4)}, frames ${String(zero.frames)}; restored ${String(back.width)}x${String(back.height)}, s ${back.camera.s.toFixed(4)}, frames ${String(back.frames)}`)
    })

    await ctx.step('a field mounted while hidden draws nothing at 0 x 0, then fits when shown', async () => {
      const hidden = await waitState(ctx, BENCH_TEST_IDS.zeroState, 'the hidden field', () => true)
      if (hidden.width !== 0 || hidden.height !== 0 || hidden.frames !== 0) throw new Error(`Hidden field: ${JSON.stringify(hidden)}`)
      if (!finiteCamera(hidden)) throw new Error(`Hidden camera: ${cameraText(hidden)}`)
      await page.getByTestId(BENCH_TEST_IDS.zeroToggle).locator('button').click()
      const shown = await waitState(ctx, BENCH_TEST_IDS.zeroState, 'the late field drawn', (s) => s.width > 0 && s.frames > 0)
      if (!finiteCamera(shown) || !backingMatches(shown)) throw new Error(`Shown: ${JSON.stringify(shown)}`)
      ctx.info('late field', `hidden 0x0 with s ${String(hidden.camera.s)} and 0 frames; shown ${String(shown.width)}x${String(shown.height)}, s ${shown.camera.s.toFixed(4)}, ${String(shown.frames)} frame(s)`)
      await ctx.screenshot('canvas-bench-late-field')
    })
    await idleStep('after the resizes and the late field')

    noErrors('in the check')
    writeFileSync(join(ctx.outDir, 'bench.json'), JSON.stringify({ gpuLine: gpu.line, onGpu: gpu.onGpu, cadence, idle, results, gpu: gpu.raw }, null, 2))
    ctx.info('written', 'bench.json')
  },
})
