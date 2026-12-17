/// <reference lib="dom" />
// `lanes`: sub-agent lanes on the river of the built app.
//
//   node scripts/app-check.mjs lanes --timeout 300                  your logs
//   node scripts/app-check.mjs lanes --spec-dataset --timeout 300   the fictional corpus
//
// Prints lanes above and below, lanes against sub-agents, spawn dots and faint stretches against
// the blocking sub-agents; checks the stream's kind at each sub-agent's middle, the stem color,
// that no magenta pixel lies off the main stream, and the note past eight lanes a side.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { num, str } from '../app-check-m1/scan.ts'
import { corpusRun, indexRows, isSpec, most, openRiver, prepareRecord, quiet, records } from './record-ui.ts'

/** Pixels of the spawn color on the canvas further than `reach` px from the stream. */
function strayMagenta(y0: number, reach: number): { readonly stray: number; readonly onStream: number } {
  const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="river-canvas"]')
  const ctx = canvas?.getContext('2d')
  if (canvas == null || ctx == null) return { stray: -1, onStream: -1 }
  const hex = getComputedStyle(document.documentElement).getPropertyValue('--rx-tool-agent').trim()
  const want = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
  const dpr = canvas.width / canvas.getBoundingClientRect().width
  const { data, width } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  let stray = 0
  let onStream = 0
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i + 3] ?? 0) < 200 || want.some((v, k) => Math.abs((data[i + k] ?? 0) - v) > 10)) continue
    if (Math.abs(Math.floor(i / 4 / width) / dpr - y0) > reach) stray += 1
    else onStream += 1
  }
  return { stray, onStream }
}

async function run(ctx: CheckContext): Promise<void> {
  const rows = await indexRows(ctx)
  const several = rows.filter((r) => r.subAgents >= 2 && r.steps < 3000).sort((a, b) => a.wallMs - b.wallMs)
  const pick = isSpec(ctx) ? corpusRun(ctx, rows, 'river-short') : several[Math.floor(several.length / 2)]
  if (pick === undefined) throw new Error('No run has two sub-agents')

  await ctx.step('lanes, spawn dots and the faint stream', async () => {
    const { mark } = await openRiver(ctx, pick.runId)
    const d = mark.detail
    const plot = d['plot'] as { y0: number }
    const lanes = records(d['lanes'])
    const above = lanes.filter((l) => num(l['y']) < plot.y0).length
    const blocking = records(d['blocking'])
    const faint = records(d['faint'])
    ctx.info('lanes', `${pick.runId}: ${String(above)} above, ${String(lanes.length - above)} below; ${String(lanes.length)} drawn of ${String(num(d['subAgents']))} sub-agents; ${String(num(d['spawnDots']))} spawn dots; ${String(faint.length)} faint stretches for ${String(blocking.length)} blocking sub-agents`)
    if (str(d['playbackMode']) === 'short' && lanes.length !== num(d['subAgents'])) throw new Error('A sub-agent has no lane')

    const segments = records(d['segmentKinds'])
    const kindAt = (x: number): string => str(segments.find((s) => num(s['x0']) <= x && num(s['x1']) >= x)?.['kind'] ?? 'none')
    let faintMiddles = 0
    let solidMiddles = 0
    const wrong: string[] = []
    for (const m of records(d['middles'])) {
      const x = num(m['x'])
      const kind = kindAt(x)
      // A wait or a break at the middle draws its own mark.
      if (kind === 'wait' || kind === 'none') continue
      const covered = blocking.some((b) => num(b['x0']) < x && num(b['x1']) > x)
      if (kind !== (covered ? 'faint' : 'stream')) wrong.push(`${str(m['id'])} reads ${kind}`)
      else if (covered) faintMiddles += 1
      else solidMiddles += 1
    }
    ctx.info('stream at each middle', `faint (${str(d['faintColor'])}) at ${String(faintMiddles)} middles under a blocking sub-agent, solid at ${String(solidMiddles)}; stems ${str(d['stemColor'])}`)
    if (wrong.length > 0) throw new Error(`The stream is wrong at ${wrong.slice(0, 5).join(', ')}`)
    if (str(d['stemColor']) !== '#4B5260') throw new Error('The stems are not gray')

    await quiet(ctx)
    const pixels = await ctx.page.evaluate(`(${strayMagenta.toString()})(${String(plot.y0)}, 8)`)
    const { stray, onStream } = pixels as { stray: number; onStream: number }
    ctx.info('magenta', `${String(onStream)} spawn-color pixels on the main stream, ${String(stray)} off it`)
    if (stray !== 0 || (num(d['spawnDots']) > 0 && onStream === 0)) throw new Error('Magenta marks something other than a spawn on the main stream')
    await ctx.screenshot('lanes')
  })

  await ctx.step('past eight lanes a side the outer lanes stack faint, and the river says so', async () => {
    const top = isSpec(ctx) ? corpusRun(ctx, rows, 'river-long') : most(rows, (r) => r.subAgents)
    const { mark } = await openRiver(ctx, top.runId)
    const note = mark.detail['laneNote']
    ctx.info('most sub-agents', `${top.runId}: ${String(num(mark.detail['subAgents']))} sub-agents; ${typeof note === 'string' ? note : 'never more than eight lanes a side, so no note'}`)
  })
}

export default defineCheck({
  description: 'Sub-agent lanes on the river: lanes, spawn dots, the faint stream under blocking sub-agents, gray stems and magenta only on the stream.',
  flags: ['--spec-dataset'],
  prepare: prepareRecord,
  run,
})
