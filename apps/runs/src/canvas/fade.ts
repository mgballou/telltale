// RendererCore: the 180 ms filter fade.
// A fade starts from the alpha a dot has when its target changes, so a second toggle mid-fade turns it back
// smoothly instead of jumping.
//
// Each dot keeps the time its own fade began. With one shared
// start time, a second toggle moved the clock for a dot still fading from the first, and that dot
// jumped: off at 0 ms, another source off at 90 ms, and a dot of the first went from 0.50 to 0.91.

/** A source filter fades over 180 ms. */
export const FADE_MS = 180

/** A dot's alpha, where and when it started its current fade, and where it is going. */
export interface FadeState {
  alpha: number
  from: number
  target: number
  /** When the current fade began, on the frame clock (`performance.now()` or a rAF time). */
  startMs: number
}

/** A dot at rest at `alpha`. */
export function restingFade(alpha: number): FadeState {
  return { alpha, from: alpha, target: alpha, startMs: 0 }
}

/** Points a dot at a new target from where it is now, starting at `nowMs`. A dot already headed there keeps its fade. */
export function retarget(state: FadeState, target: number, nowMs: number): void {
  if (state.target === target) return
  state.from = state.alpha
  state.target = target
  state.startMs = nowMs
}

/**
 * Moves the alpha linearly toward the target, `nowMs - startMs` into a fade of `durationMs`.
 * Returns true while the alpha is still short of its target, so `onFrame` keeps waking only then.
 */
export function stepFade(state: FadeState, nowMs: number, durationMs: number = FADE_MS): boolean {
  if (state.alpha === state.target) return false
  const k = durationMs > 0 ? (nowMs - state.startMs) / durationMs : 1
  if (!(k < 1)) {
    state.alpha = state.target
    return false
  }
  state.alpha = state.from + (state.target - state.from) * Math.max(0, k)
  return true
}
