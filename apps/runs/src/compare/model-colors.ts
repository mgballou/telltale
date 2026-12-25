import { swatchColorOf } from '@/components/legend-rail'

import type { CompareView } from '../reader/api'
import { modelSwatchOf } from '../tokens/model-swatch'
import type { ModelSwatch } from '../tokens/model-swatch'

/** Every model family of the two periods, most runs across both first. */
export function familiesOf({ modelMixA, modelMixB }: Pick<CompareView, 'modelMixA' | 'modelMixB'>): string[] {
  const runs = new Map<string, number>()
  for (const { family, runCount } of [...modelMixA, ...modelMixB]) runs.set(family, (runs.get(family) ?? 0) + runCount)
  return [...runs].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1)).map(([family]) => family)
}

/**
 * The colors for models whose default swatch is already taken. Each is at least 20 apart
 * (CIEDE2000) from the six model swatches and from the others, and at least 14 apart when a galaxy
 * fades either one with age; tests in `compare-charts.test.tsx` hold both. A hue picked by formula
 * can land beside a default swatch, and a darker shade of one color looks like an old dot of it.
 */
export const EXTRA_MODEL_COLORS = ['#5AFF1E', '#FF1ED2', '#F05A1E', '#A5F0F0', '#FFB496', '#87961E', '#FFD2FF', '#E1E1B4'] as const

/**
 * Compare shares these overrides across both periods and keeps the default colors elsewhere.
 *
 * With more models to recolor than colors, the ones with the largest share of either period get
 * their own and the rest share. Models share a color only when none of them grew while another
 * shrank, so a switch from one model to another always changes the color: a model stays on its
 * swatch if it moved the way the swatch did, and otherwise joins one color for the rest that grew
 * or one for the rest that shrank. Each of those two is taken from the eight only when needed.
 */
export function compareModelColors(view: Pick<CompareView, 'modelMixA' | 'modelMixB'> | null): ReadonlyMap<string, string> {
  if (view === null) return new Map()
  const holders = new Map<ModelSwatch, string>()
  // Sort by family name so a change in counts or swapping the periods does not recolor the key.
  const repeats = familiesOf(view).sort().filter((family) => {
    const swatch = modelSwatchOf(family)
    if (holders.has(swatch)) return true
    holders.set(swatch, family)
    return false
  })
  // From the counts: `sharePercent` is rounded, which can hide a small move.
  const [before, after] = [sharesOf(view.modelMixA), sharesOf(view.modelMixB)]
  const topShare = (family: string): number => Math.max(before.get(family) ?? 0, after.get(family) ?? 0)
  const moveOf = (family: string): number => Math.sign((after.get(family) ?? 0) - (before.get(family) ?? 0))
  const bySize = [...repeats].sort((a, b) => topShare(b) - topShare(a))

  /** The models past the `own` largest that cannot stay on their swatch, each with the way it moved. */
  const crowdedOut = (own: number): Map<string, number> => {
    const rest = new Set(bySize.slice(own))
    const swatchMoves = new Map([...holders].map(([swatch, family]) => [swatch, moveOf(family)]))
    const out = new Map<string, number>()
    for (const family of repeats) {
      const move = moveOf(family)
      if (!rest.has(family) || move === 0) continue
      const swatch = modelSwatchOf(family)
      // The first model that moved decides for a swatch whose own model did not.
      const swatchMove = swatchMoves.get(swatch) ?? 0
      if (swatchMove === 0) swatchMoves.set(swatch, move)
      else if (move !== swatchMove) out.set(family, move)
    }
    return out
  }
  // Every shared color leaves one fewer for a model of its own, which can crowd out one more.
  let shared = 0
  let out = crowdedOut(EXTRA_MODEL_COLORS.length)
  while (new Set(out.values()).size > shared) {
    shared += 1
    out = crowdedOut(EXTRA_MODEL_COLORS.length - shared)
  }

  const own = new Set(bySize.slice(0, EXTRA_MODEL_COLORS.length - shared))
  const overrides = new Map<string, string>()
  const colorOfMove = new Map<number, string>()
  let used = 0
  for (const family of repeats) {
    const move = out.get(family)
    if (move === undefined && !own.has(family)) continue
    const color = (move === undefined ? undefined : colorOfMove.get(move)) ?? EXTRA_MODEL_COLORS[used++]
    if (color === undefined) continue
    if (move !== undefined) colorOfMove.set(move, color)
    overrides.set(family, color)
  }
  return overrides
}

/** Each family's part of a period's runs, 0 to 1. */
function sharesOf(mix: CompareView['modelMixA']): ReadonlyMap<string, number> {
  const total = mix.reduce((sum, { runCount }) => sum + runCount, 0)
  return new Map(mix.map(({ family, runCount }) => [family, runCount / total]))
}

export function compareColorOf(family: string, overrides: ReadonlyMap<string, string>): string {
  return overrides.get(family) ?? swatchColorOf(family)
}
