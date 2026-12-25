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
 * them and the rest keep their shared swatch. Shares sum to 100% a period, so a model left out has
 * at most 200 / 9, about 22%, of either.
 */
export function compareModelColors(view: Pick<CompareView, 'modelMixA' | 'modelMixB'> | null): ReadonlyMap<string, string> {
  if (view === null) return new Map()
  const seen = new Set<ModelSwatch>()
  // Sort by family name so a change in counts or swapping the periods does not recolor the key.
  const repeats = familiesOf(view).sort().filter((family) => {
    const swatch = modelSwatchOf(family)
    if (!seen.has(swatch)) {
      seen.add(swatch)
      return false
    }
    return true
  })
  const topShare = new Map<string, number>()
  for (const { family, sharePercent } of [...view.modelMixA, ...view.modelMixB]) {
    topShare.set(family, Math.max(topShare.get(family) ?? 0, sharePercent))
  }
  const kept = new Set([...repeats]
    .sort((a, b) => (topShare.get(b) ?? 0) - (topShare.get(a) ?? 0))
    .slice(0, EXTRA_MODEL_COLORS.length))
  const overrides = new Map<string, string>()
  for (const family of repeats) {
    const color = EXTRA_MODEL_COLORS[overrides.size]
    if (color !== undefined && kept.has(family)) overrides.set(family, color)
  }
  return overrides
}

export function compareColorOf(family: string, overrides: ReadonlyMap<string, string>): string {
  return overrides.get(family) ?? swatchColorOf(family)
}
