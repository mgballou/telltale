// The filter chips a pick in the search palette adds to the Index. Each chip is one `IndexFilter`;
// `getIndexView` and `search` both take the list, so a chip narrows the galaxy, the strip, the
// rail and the next search alike.

import type { IndexFilter, SearchFileHit, SearchFilterSuggestion, SearchToolHit } from '../reader/api'

export interface FilterChip {
  /** `<kind>:<value>`: one chip per filter, however it was picked. */
  readonly id: string
  readonly label: string
  readonly filter: IndexFilter
}

const chipId = (filter: IndexFilter): string => `${filter.kind}:${filter.value}`

/** The last `keep` segments of a path, after `…/` when it drops any. Either slash splits. */
export function shortPath(path: string, keep = 3): string {
  const parts = path.split(/[\\/]+/).filter((p) => p !== '')
  if (parts.length <= keep) return path
  return `…/${parts.slice(-keep).join('/')}`
}

export function chipOfSuggestion(s: SearchFilterSuggestion): FilterChip {
  const filter: IndexFilter = { kind: s.kind, value: s.value }
  return { id: chipId(filter), label: s.label, filter }
}

export function chipOfFile(hit: SearchFileHit): FilterChip {
  const filter: IndexFilter = { kind: 'file', value: hit.path }
  return { id: chipId(filter), label: `file: ${shortPath(hit.path)}`, filter }
}

export function chipOfTool(hit: SearchToolHit): FilterChip {
  const filter: IndexFilter = { kind: 'tool', value: hit.rawToolName }
  return { id: chipId(filter), label: `tool: ${hit.rawToolName}`, filter }
}

/** Adds `chip` at the end, unless a chip for the same filter is there already. */
export function withChip(chips: readonly FilterChip[], chip: FilterChip): readonly FilterChip[] {
  return chips.some((c) => c.id === chip.id) ? chips : [...chips, chip]
}

export function withoutChip(chips: readonly FilterChip[], id: string): readonly FilterChip[] {
  return chips.filter((c) => c.id !== id)
}

export const filtersOf = (chips: readonly FilterChip[]): readonly IndexFilter[] => chips.map((c) => c.filter)
