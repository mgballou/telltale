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

/** Compare shares these overrides across both periods and keeps the default colors elsewhere. */
export function compareModelColors(view: CompareView | null): ReadonlyMap<string, string> {
  const overrides = new Map<string, string>()
  const seen = new Set<ModelSwatch>()
  // Sort by family name so a change in counts or swapping the periods does not recolor the key.
  for (const family of view === null ? [] : familiesOf(view).sort()) {
    const swatch = modelSwatchOf(family)
    if (seen.has(swatch)) {
      // Space successive colors around the hue wheel, starting with blue.
      const hue = (218 + overrides.size * 137.508) % 360
      overrides.set(family, `hsl(${hue.toFixed(3)} 88% 68%)`)
    }
    seen.add(swatch)
  }
  return overrides
}

export function compareColorOf(family: string, overrides: ReadonlyMap<string, string>): string {
  return overrides.get(family) ?? swatchColorOf(family)
}
