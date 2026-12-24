// What the search palette lists, as sections of pickable items. Pure, so the order the arrow keys
// walk is the order on screen and a test can read it without rendering.
//
// With a query: RUNS (the best few, headed by how many runs match in all), FILES, TOOLS and
// FILTER, each left out when empty. With no query: the newest runs of the Index reply already
// held, so opening the palette asks the reader for nothing.

import type { IndexView, SearchFileHit, SearchFilterSuggestion, SearchResult, SearchRow, SearchToolHit } from '../reader/api'

export type PaletteItem =
  | { readonly kind: 'run'; readonly key: string; readonly row: SearchRow }
  | { readonly kind: 'file'; readonly key: string; readonly hit: SearchFileHit }
  | { readonly kind: 'tool'; readonly key: string; readonly hit: SearchToolHit }
  | { readonly kind: 'filter'; readonly key: string; readonly suggestion: SearchFilterSuggestion }

export interface PaletteSection {
  readonly id: 'recent' | 'runs' | 'files' | 'tools' | 'filter'
  readonly title: string
  /** Shown beside the title; null shows none. */
  readonly count: number | null
  readonly items: readonly PaletteItem[]
}

/** Rows the empty palette lists. */
export const RECENT_RUNS = 5

const runItem = (row: SearchRow): PaletteItem => ({ kind: 'run', key: `run:${row.runId}`, row })

/** The newest `n` runs the view shows (a filter's hidden runs left out), newest first. */
export function recentRuns(view: IndexView | null, n = RECENT_RUNS): readonly SearchRow[] {
  if (view === null) return []
  const rows: SearchRow[] = []
  for (const g of view.projectGalaxies) for (const r of g.runs) if (r.visible) rows.push(r.row)
  return rows.sort((a, b) => Number(b.startedAt) - Number(a.startedAt)).slice(0, n)
}

export function sectionsOf(result: SearchResult | null, recent: readonly SearchRow[]): readonly PaletteSection[] {
  if (result === null) {
    return recent.length === 0 ? [] : [{ id: 'recent', title: 'RECENT RUNS', count: null, items: recent.map(runItem) }]
  }
  const sections: PaletteSection[] = []
  if (result.runs.length > 0) sections.push({ id: 'runs', title: 'RUNS', count: result.matchedRunIds.length, items: result.runs.map(runItem) })
  if (result.files.length > 0) {
    sections.push({ id: 'files', title: 'FILES', count: result.files.length, items: result.files.map((hit) => ({ kind: 'file', key: `file:${hit.path}`, hit })) })
  }
  if (result.tools.length > 0) {
    sections.push({ id: 'tools', title: 'TOOLS', count: result.tools.length, items: result.tools.map((hit) => ({ kind: 'tool', key: `tool:${hit.rawToolName}`, hit })) })
  }
  if (result.filterSuggestions.length > 0) {
    sections.push({
      id: 'filter',
      title: 'FILTER',
      count: null,
      items: result.filterSuggestions.map((suggestion) => ({ kind: 'filter', key: `filter:${suggestion.id}`, suggestion })),
    })
  }
  return sections
}

export const itemsOf = (sections: readonly PaletteSection[]): readonly PaletteItem[] => sections.flatMap((s) => s.items)
