// The long run's small map: the whole axis in one strip, so the brush on it says where the river
// is looking. Steps are specks by tool, lanes above and below the line, waits are red dashes and
// idle breaks gaps with a zigzag. It shares the river's axis, so a place here is the same place
// there.

import { ArcBuckets } from '../canvas'
import { uOf } from '../river/axis'
import type { SqueezedAxis } from '../river/axis'
import type { RiverData } from '../river/model'
import type { RiverPalette } from '../river/river-scene'

const SPECK_PX = 1.3
const LANE_STEP_PX = 3
const FAILURE_TICK_PX = 5

export function drawMinimap(ctx: CanvasRenderingContext2D, width: number, height: number, data: RiverData, axis: SqueezedAxis, palette: RiverPalette): void {
  const y0 = Math.round(height / 2)
  const x = (t: number): number => uOf(axis, t) * width
  ctx.clearRect(0, 0, width, height)

  ctx.strokeStyle = palette.axis
  ctx.lineWidth = 1
  ctx.beginPath()
  for (const s of axis.stretches) {
    ctx.moveTo(s.u0 * width, y0 + 0.5)
    ctx.lineTo(s.u1 * width, y0 + 0.5)
  }
  for (const b of axis.breaks) {
    const a = b.u0 * width
    const w = (b.u1 - b.u0) * width
    ctx.moveTo(a, y0)
    ctx.lineTo(a + w * 0.25, y0 - 2)
    ctx.lineTo(a + w * 0.5, y0 + 2)
    ctx.lineTo(a + w * 0.75, y0 - 2)
    ctx.lineTo(a + w, y0)
  }
  ctx.stroke()

  ctx.strokeStyle = palette.wait
  ctx.setLineDash([3, 2])
  ctx.beginPath()
  for (const w of data.waits) {
    ctx.moveTo(x(w.startedAt), y0 + 0.5)
    ctx.lineTo(Math.max(x(w.startedAt) + 2, x(w.endedAt)), y0 + 0.5)
  }
  ctx.stroke()
  ctx.setLineDash([])

  const room = Math.max(1, Math.floor((y0 - 2) / LANE_STEP_PX))
  const lanes = new Map((data.subAgents ?? []).map((a) => [a.id, Math.sign(a.lane) * (((Math.abs(a.lane) - 1) % room) + 1)]))
  const buckets = new ArcBuckets()
  for (const s of data.steps) {
    const agent = s.agent ?? null
    const lane = agent === null ? 0 : (lanes.get(agent) ?? 0)
    buckets.add(s.category === 'Agent' && agent !== null ? palette.tools.Other : palette.tools[s.category], 1, x(s.startedAt), y0 + lane * LANE_STEP_PX, SPECK_PX)
  }
  buckets.fill(ctx)

  // Failures along the foot of the map, so a cluster shows wherever the river is looking.
  ctx.strokeStyle = palette.bad
  ctx.beginPath()
  for (const t of data.failures ?? []) {
    ctx.moveTo(x(t), height - FAILURE_TICK_PX)
    ctx.lineTo(x(t), height)
  }
  ctx.stroke()
}
