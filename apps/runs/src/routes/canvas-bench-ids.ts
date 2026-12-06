// The canvas bench's plan as plain data. `canvas-bench.tsx` renders from it, and
// `scripts/app-check-m2/canvas-bench.ts` imports it under Windows Node to know the route, the
// phases and where the page writes what it measured. Keep it free of React, browser calls and
// imports.

export const CANVAS_BENCH_ROUTE = '#/canvas-bench'

/** The fictional dataset's index (1,070 runs) and the stress case. */
export const BENCH_RUN_COUNTS = [1070, 10000] as const
export type BenchRunCount = (typeof BENCH_RUN_COUNTS)[number]

export interface BenchPhase {
  readonly id: 'full' | 'snap' | 'esc' | 'snap-2' | 'fade' | 'deep'
  readonly label: string
  /** How long the phase records frames. */
  readonly ms: number
}

/**
 * The bench's fixed sequence: phases, order and lengths. Every frame redraws during a
 * phase, so the numbers are the cost of a moving field.
 */
export const BENCH_PHASES: readonly BenchPhase[] = [
  { id: 'full', label: 'full view', ms: 1200 },
  { id: 'snap', label: 'snap to web-app', ms: 700 },
  { id: 'esc', label: 'Esc back out', ms: 900 },
  { id: 'snap-2', label: 'snap to billing-api', ms: 900 },
  { id: 'fade', label: 'source filter fade', ms: 900 },
  { id: 'deep', label: 'deep zoom, rings on', ms: 900 },
]

export const BENCH_TEST_IDS = {
  root: 'canvas-bench',
  field: 'canvas-bench-field',
  canvas: 'canvas-bench-canvas',
  /** Carries `data-state`, a `BenchState` as JSON, rewritten whenever the field comes to rest. */
  state: 'canvas-bench-state',
  /** Carries `data-result`, a `BenchResult` as JSON, once a bench has run. */
  result: 'canvas-bench-result',
  hovered: 'canvas-bench-hovered',
  run: 'canvas-bench-run',
  collapse: 'canvas-bench-collapse',
  zero: 'canvas-bench-zero',
  zeroToggle: 'canvas-bench-zero-toggle',
  zeroState: 'canvas-bench-zero-state',
  runs: (count: BenchRunCount): string => `canvas-bench-runs-${String(count)}`,
} as const

export interface BenchCamera {
  readonly x: number
  readonly y: number
  readonly s: number
}

/** What a field shows when it comes to rest. Sizes are CSS px, the backing store device px. */
export interface BenchState {
  readonly runs: number
  readonly width: number
  readonly height: number
  readonly dpr: number
  readonly backingWidth: number
  readonly backingHeight: number
  readonly camera: BenchCamera
  /** Frames drawn since the field mounted. */
  readonly frames: number
  readonly hovered: string | null
  /** A dot on screen with room around it, in window coordinates, for the check to point at. */
  readonly probe: { readonly id: string; readonly clientX: number; readonly clientY: number } | null
}

export interface BenchPhaseResult {
  readonly phase: string
  readonly frames: number
  readonly fps: number
  readonly frameP95Ms: number
  /** JS time inside onFrame, from performance.now() around it. */
  readonly drawAvgMs: number
  readonly drawP95Ms: number
  readonly onScreen: number
}

export interface BenchResult {
  readonly runs: number
  readonly width: number
  readonly height: number
  readonly dpr: number
  readonly phases: readonly BenchPhaseResult[]
}
