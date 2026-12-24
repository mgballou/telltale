// `search`: the ⌘K query over run titles,
// project names and models, the files each run touched and the tools it used. Pure: the
// service builds a `SearchIndex` once per index version and asks it per keystroke.
//
// What matches, case folded: a run whose title, project name, model id or model family holds
// the query, or that touched a file or used a tool whose name holds it. `matchedRunIds` has
// every such run in scope; `runs` lists the best `limit`, ranked by where the match fell
// (title, project, model, then file or tool) and then newest first. Scope is the range, the
// unhidden labels and every active filter, as on the Index; the brush does not
// narrow a search. A reply names no log path: a file hit is a file the run touched, so its
// `file` filter always finds the runs it counts.

import { instant, modelFamilyOf, toolCategoryOf } from 'agent-logs'
import type { AbsPath, RunnerKind, ScanIndexEntry } from 'agent-logs'

import type { SearchFileHit, SearchFilterSuggestion, SearchRequest, SearchResult, SearchRow, SearchToolHit } from './api'
import type { IndexInputs } from './index-view'
import { checkIndexViewRequest, dayIndex, localDays, passes, searchRowOf, spanOf, windowOf } from './index-view'
import type { Checked } from './wire'
import { invalid, isObject } from './wire'

/** `files` and `tools` list at most this many. */
export const SEARCH_HITS_MAX = 20
/** Filter suggestions per kind. */
const SUGGESTIONS_PER_KIND = 5
const LIMIT_MAX = 500

export function checkSearchRequest(params: unknown): Checked<SearchRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  // The scope fields are the Index's, checked the same way; a search has no brush.
  const scope = checkIndexViewRequest({ ...params, brush: null })
  if (!scope.ok) return scope
  const { query, limit } = params
  if (typeof query !== 'string' || query.trim().length === 0) return { ok: false, error: invalid('query', 'Expected a query with at least one letter') }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > LIMIT_MAX) {
    return { ok: false, error: invalid('limit', `Expected a whole number from 0 to ${String(LIMIT_MAX)}`) }
  }
  const { range, asOf, timeZone, hiddenSourceLabels, filters } = scope.value
  return { ok: true, value: { query, limit, range, asOf, timeZone, hiddenSourceLabels, filters } }
}

/** Where a run's match fell; lower ranks first. */
const TITLE = 0
const PROJECT = 1
const MODEL = 2
const ELSEWHERE = 3

interface Named<T> {
  readonly name: T
  readonly lower: string
  /** Positions in `entries` of the runs that hold it. */
  readonly runs: readonly number[]
}

/** The index folded for searching: built once per index version. */
export class SearchIndex {
  readonly entries: readonly ScanIndexEntry[]
  readonly #title: readonly string[]
  readonly #project: readonly string[]
  readonly #model: readonly string[]
  readonly #files: readonly Named<AbsPath>[]
  readonly #tools: readonly (Named<string> & { readonly runner: RunnerKind })[]

  constructor(inputs: IndexInputs) {
    this.entries = inputs.entries
    this.#title = this.entries.map((e) => e.title.toLowerCase())
    this.#project = this.entries.map((e) => e.projectName.toLowerCase())
    this.#model = this.entries.map((e) => `${e.primaryModel}\n${modelFamilyOf(e.primaryModel)}`.toLowerCase())
    const files = new Map<AbsPath, number[]>()
    const tools = new Map<string, { runner: RunnerKind; runs: number[] }>()
    this.entries.forEach((e, i) => {
      for (const path of new Set(e.filesTouched)) {
        const runs = files.get(path)
        if (runs === undefined) files.set(path, [i])
        else runs.push(i)
      }
      for (const tool of new Set(e.toolsUsed)) {
        const held = tools.get(tool)
        if (held === undefined) tools.set(tool, { runner: e.runner, runs: [i] })
        else held.runs.push(i)
      }
    })
    this.#files = [...files].map(([name, runs]) => ({ name, lower: name.toLowerCase(), runs }))
    this.#tools = [...tools].map(([name, t]) => ({ name, lower: name.toLowerCase(), runs: t.runs, runner: t.runner }))
  }

  search(request: SearchRequest): SearchResult {
    const q = request.query.trim().toLowerCase()
    const { earliest, latest } = spanOf(this.entries)
    const window = windowOf(request.range, Number(request.asOf), request.timeZone, earliest, latest)
    const hidden = new Set(request.hiddenSourceLabels)
    const n = this.entries.length
    const inScope = new Uint8Array(n)
    const rank = new Uint8Array(n).fill(255)
    for (let i = 0; i < n; i += 1) {
      const e = this.entries[i]
      if (e === undefined) continue
      const t = Number(e.startedAt)
      if (t < window.start || t >= window.end || hidden.has(e.sourceLabel) || !request.filters.every((f) => passes(e, f))) continue
      inScope[i] = 1
      if (this.#title[i]?.includes(q) === true) rank[i] = TITLE
      else if (this.#project[i]?.includes(q) === true) rank[i] = PROJECT
      else if (this.#model[i]?.includes(q) === true) rank[i] = MODEL
    }

    const hitsOf = <T>(named: readonly Named<T>[]): { name: T; item: Named<T>; runCount: number }[] => {
      const out: { name: T; item: Named<T>; runCount: number }[] = []
      for (const item of named) {
        if (!item.lower.includes(q)) continue
        let runCount = 0
        for (const i of item.runs) {
          if (inScope[i] !== 1) continue
          runCount += 1
          if ((rank[i] ?? 255) > ELSEWHERE) rank[i] = ELSEWHERE
        }
        if (runCount > 0) out.push({ name: item.name, item, runCount })
      }
      return out.sort((a, b) => b.runCount - a.runCount || (a.item.lower < b.item.lower ? -1 : a.item.lower > b.item.lower ? 1 : 0))
    }
    const fileHits = hitsOf(this.#files)
    const toolHits = hitsOf(this.#tools)

    const matched: number[] = []
    for (let i = 0; i < n; i += 1) if ((rank[i] ?? 255) <= ELSEWHERE) matched.push(i)
    const byRank = [...matched].sort((a, b) => {
      const ea = this.entries[a]
      const eb = this.entries[b]
      return (rank[a] ?? 255) - (rank[b] ?? 255) || Number(eb?.startedAt ?? 0) - Number(ea?.startedAt ?? 0) || a - b
    })
    const runs: SearchRow[] = []
    for (const i of byRank.slice(0, request.limit)) {
      const e = this.entries[i]
      if (e !== undefined) runs.push(searchRowOf(e))
    }

    const days = localDays(request.timeZone, window.start, window.end)
    const perDay = new Array<number>(days.length).fill(0)
    for (const i of matched) {
      const d = dayIndex(days, Number(this.entries[i]?.startedAt ?? 0))
      if (d >= 0) perDay[d] = (perDay[d] ?? 0) + 1
    }

    const files: SearchFileHit[] = fileHits.slice(0, SEARCH_HITS_MAX).map((h) => ({ path: h.name, runCount: h.runCount }))
    const tools: SearchToolHit[] = toolHits.slice(0, SEARCH_HITS_MAX).map((h) => {
      const runner = this.#tools.find((t) => t.name === h.name)?.runner ?? 'claude_code'
      return { rawToolName: h.name, category: toolCategoryOf(runner, h.name), runCount: h.runCount }
    })

    return {
      query: request.query,
      runs,
      matchedRunIds: matched.flatMap((i) => {
        const e = this.entries[i]
        return e === undefined ? [] : [e.runId]
      }),
      matchedByDay: days.flatMap((date, d) => ((perDay[d] ?? 0) > 0 ? [{ date: instant(date), count: perDay[d] ?? 0 }] : [])),
      files,
      tools,
      filterSuggestions: this.#suggestions(q, inScope),
    }
  }

  /** One per project, model family or source label whose name holds the query, in scope. */
  #suggestions(q: string, inScope: Uint8Array): SearchFilterSuggestion[] {
    const projects = new Map<string, string>()
    const families = new Set<string>()
    const labels = new Set<string>()
    this.entries.forEach((e, i) => {
      if (inScope[i] !== 1) return
      if (e.projectName.toLowerCase().includes(q)) projects.set(e.projectId, e.projectName)
      const family = modelFamilyOf(e.primaryModel)
      if (family.toLowerCase().includes(q)) families.add(family)
      if (e.sourceLabel.toLowerCase().includes(q)) labels.add(e.sourceLabel)
    })
    const sorted = (xs: Iterable<string>): string[] => [...xs].sort().slice(0, SUGGESTIONS_PER_KIND)
    return [
      ...[...projects]
        .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
        .slice(0, SUGGESTIONS_PER_KIND)
        .map(([id, name]) => ({ id: `project:${id}`, label: `project: ${name}`, kind: 'project' as const, value: id })),
      ...sorted(families).map((f) => ({ id: `model:${f}`, label: `model: ${f}`, kind: 'model' as const, value: f })),
      ...sorted(labels).map((l) => ({ id: `source:${l}`, label: `source: ${l}`, kind: 'source' as const, value: l })),
    ]
  }
}
