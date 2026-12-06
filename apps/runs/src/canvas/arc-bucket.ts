// RendererCore: batched arcs.
// A color holds seven slots, one per alpha step, so adding a dot builds no string.
//
// One path and one fill() per color and alpha step. Never a beginPath() and fill() per dot, and
// never a sprite per dot: the galaxy bench measured drawImage at 2-10x the JS cost.

/** Dots of one color and one alpha step, as a flat stride-3 list: [x, y, r, x, y, r, ...]. */
export interface ArcBucket {
  readonly color: string
  /** One of 0, 1/6, 2/6, ..., 1. */
  readonly alpha: number
  readonly coords: number[]
}

/** Alpha is drawn in sixths. */
export const ALPHA_STEPS = 6

/** The alpha step a dot draws at: `round(alpha * 6) / 6`, clamped to [0, 1]. */
export function alphaStep(alpha: number): number {
  return alphaStepIndex(alpha) / ALPHA_STEPS
}

/** 0..6, the slot of `alphaStep(alpha)`. NaN draws as 0. */
export function alphaStepIndex(alpha: number): number {
  if (!(alpha > 0)) return 0
  return Math.min(ALPHA_STEPS, Math.round(alpha * ALPHA_STEPS))
}

const FULL_TURN = Math.PI * 2

/**
 * The buckets of one frame. `clear()` empties them and keeps their arrays, so a frame after the
 * first allocates nothing for colors it has seen.
 */
export class ArcBuckets {
  private readonly byColor = new Map<string, ArcBucket[]>()
  private readonly order: ArcBucket[] = []

  clear(): void {
    for (const bucket of this.order) bucket.coords.length = 0
  }

  /** Adds a dot. A dot whose alpha rounds to 0 is not drawn. */
  add(color: string, alpha: number, x: number, y: number, r: number): void {
    const step = alphaStepIndex(alpha)
    if (step === 0 || !(r > 0)) return
    let slots = this.byColor.get(color)
    if (slots === undefined) {
      slots = []
      this.byColor.set(color, slots)
    }
    let bucket = slots[step]
    if (bucket === undefined) {
      bucket = { color, alpha: step / ALPHA_STEPS, coords: [] }
      slots[step] = bucket
      this.order.push(bucket)
    }
    bucket.coords.push(x, y, r)
  }

  /** The buckets that hold a dot, in the order their first dot arrived. */
  buckets(): readonly ArcBucket[] {
    return this.order.filter((b) => b.coords.length > 0)
  }

  /** Dots added since the last clear. */
  count(): number {
    let n = 0
    for (const bucket of this.order) n += bucket.coords.length / 3
    return n
  }

  /** One path and one fill per bucket. Leaves globalAlpha at 1. */
  fill(ctx: CanvasRenderingContext2D): number {
    let fills = 0
    for (const bucket of this.order) {
      const c = bucket.coords
      if (c.length === 0) continue
      ctx.globalAlpha = bucket.alpha
      ctx.fillStyle = bucket.color
      ctx.beginPath()
      for (let i = 0; i < c.length; i += 3) {
        const x = c[i] ?? 0
        const y = c[i + 1] ?? 0
        const r = c[i + 2] ?? 0
        ctx.moveTo(x + r, y)
        ctx.arc(x, y, r, 0, FULL_TURN)
      }
      ctx.fill()
      fills += 1
    }
    ctx.globalAlpha = 1
    return fills
  }
}
