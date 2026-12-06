// Generated dots for the canvas bench: a fixed seed, six fictional projects, a fixed model and
// source mix and log-normal token sizes, so every bench draws the same field. Nothing here is
// read from disk or from real logs.

import type { FadeState } from '../canvas'
import { MODEL_PALETTE } from '../tokens/tokens'

export interface BenchProject {
  readonly name: string
  readonly cx: number
  readonly cy: number
  /** World radius: 9.5 * sqrt(the project's count at 1,070 runs), so the stress case packs denser. */
  readonly r: number
  readonly runs: BenchRun[]
  /** Runs whose source is shown; recounted when a source toggles. */
  visible: number
}

export interface BenchRun {
  readonly id: string
  readonly project: BenchProject
  readonly x: number
  readonly y: number
  /** 0 is the newest; the newest sit at the core and draw brightest. */
  readonly age: number
  /** World radius from tokens, before the zoom curve. */
  readonly r: number
  readonly color: string
  readonly source: string
  readonly subAgents: number
  readonly fade: FadeState
}

export interface BenchData {
  readonly projects: readonly BenchProject[]
  readonly runs: readonly BenchRun[]
}

function modelColor(label: string): string {
  const token = MODEL_PALETTE.tokens.find((t) => t.label === label)
  if (token === undefined) throw new Error(`No model token labeled ${label}`)
  return token.value
}

/** Model label and share of 1,070. */
const MODELS: readonly (readonly [string, number])[] = [
  ['claude-opus', 386],
  ['gpt-6-luna', 301],
  ['claude-sonnet', 228],
  ['gpt-6.1-sol', 99],
  ['claude-haiku', 56],
]

/** Fictional source names and their share of 1,070. */
export const BENCH_SOURCES: readonly (readonly [string, number])[] = [
  ['dana-mbp', 402],
  ['ci-vm-02', 318],
  ['team-export', 261],
  ['raj-desktop', 89],
]

/** Fictional projects: name, runs at 1,070, world center. */
const PROJECTS: readonly (readonly [string, number, number, number])[] = [
  ['web-app', 412, 0, 40],
  ['billing-api', 286, 700, -300],
  ['infra', 171, -650, 330],
  ['data-pipeline', 98, -640, -330],
  ['mobile', 62, 680, 380],
  ['docs-site', 41, 20, -520],
]

/** The world box the full view fits: centered on (20, -20), 1,800 x 1,250. */
export const WORLD_FIT = { cx: 20, cy: -20, width: 1800, height: 1250 } as const

function pick<T extends readonly [string, number]>(list: readonly T[], total: number, rnd: () => number): T {
  let left = rnd() * total
  for (const item of list) {
    left -= item[1]
    if (left <= 0) return item
  }
  const first = list[0]
  if (first === undefined) throw new Error('pick from an empty list')
  return first
}

export function generateBenchData(totalRuns: number): BenchData {
  let seed = 7
  const rnd = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647
  const gauss = (): number => {
    let u = 0
    while (u === 0) u = rnd()
    const v = rnd()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  const scale = totalRuns / 1070
  const colors = new Map(MODELS.map(([label]) => [label, modelColor(label)]))
  const projects: BenchProject[] = []
  const runs: BenchRun[] = []
  for (const [index, [name, count, cx, cy]] of PROJECTS.entries()) {
    // Rounding each project's share gives 9,999 at 10,000. The last
    // project takes what is left, so the total is exact and no earlier run moves.
    const n = index === PROJECTS.length - 1 ? totalRuns - runs.length : Math.round(count * scale)
    const project: BenchProject = { name, cx, cy, r: 9.5 * Math.sqrt(count), runs: [], visible: n }
    for (let i = 0; i < n; i += 1) {
      const age = i / n
      const angle = i * 2.39996 + gauss() * 0.25
      const radius = project.r * Math.sqrt(age) * (0.85 + 0.3 * rnd())
      // Log-normal around a p50 of 0.84M tokens, p90 about 12M, capped at 60M.
      const tokens = Math.min(60e6, Math.exp(Math.log(841789) + 1.95 * gauss()))
      const model = pick(MODELS, 1070, rnd)
      const source = pick(BENCH_SOURCES, 1070, rnd)
      const subAgents = rnd() < 0.45 ? 0 : Math.min(6, Math.floor(-Math.log(rnd()) * 1.6))
      // Two more draws per run (a start time and minutes) that the bench does not use. They
      // stay, so the seeded stream puts every later run in the same place.
      rnd()
      gauss()
      const run: BenchRun = {
        id: `${name}-${String(i)}`,
        project,
        x: cx + Math.cos(angle) * radius,
        y: cy + Math.sin(angle) * radius,
        age,
        r: Math.max(1.1, 1.1 + 1.15 * Math.log10(Math.max(1, tokens / 1e4))),
        color: colors.get(model[0]) ?? '#9CA3AF',
        source: source[0],
        subAgents,
        fade: { alpha: 1, from: 1, target: 1, startMs: 0 },
      }
      project.runs.push(run)
      runs.push(run)
    }
    projects.push(project)
  }
  return { projects, runs }
}
