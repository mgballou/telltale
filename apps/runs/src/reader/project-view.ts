// `getProjectView`: one project's totals, model and tool shares, and runs, for a range, hidden
// source labels and ⌘K filters. Pure: the service passes in what the index holds, and nothing
// here reads a clock or a disk. `asOf` and `timeZone` come from the request.
//
// Where the API leaves a point open, this follows the Index so the two screens never disagree:
// - A range becomes dates exactly as `getIndexView` does it, and `all` starts at the earliest
//   indexed run of any project, not of this one.
// - A known project with no runs in range answers zero and empty lists. `not-found` is for an
//   id the index does not hold.
// - A run is visible when its source label is not hidden and it passes every filter. A hidden
//   run stays in `runs` with `visible: false` and counts in no sum.
// - Tool shares keep every category with a count above zero, `Agent` and `Other` included, in
//   the order of `TOOL_CATEGORIES`. Model shares run biggest first.
// - A figure the logs do not give stays a tagged estimate with its reason (`sumCostEstimates`);
//   an empty project's estimate is `unmeasured`, never 0.

import { duration, modelFamilyOf, projectId, sumCostEstimates, sumCostLines, TOOL_CATEGORIES } from 'agent-logs'
import type { CostEstimate, Project, ProjectId, ScanIndexEntry, ToolCategory } from 'agent-logs'

import { windowOf } from '../lib/local-days'
import type { DateRangeValue, GalaxyRun, ModelShare, ProjectView, ProjectViewRequest, QueryScope, TimeRangeKey, ToolShare } from './api'
import { checkIndexViewRequest, indexRowOf, passes, spanOf } from './index-view'
import type { Checked } from './wire'
import { brandOf, invalid, isObject } from './wire'

/* ------------------------------------------------------------- the check -- */

/** The fields both project calls share: the Index's scope and range, then the project id. */
export function checkProjectScope(params: unknown): Checked<QueryScope & { readonly projectId: ProjectId; readonly range: TimeRangeKey }> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const shared = checkIndexViewRequest({ ...params, brush: null })
  if (!shared.ok) return shared
  const id = params['projectId']
  if (typeof id !== 'string') return { ok: false, error: invalid('projectId', 'Expected a project id') }
  const checked = brandOf('projectId', () => projectId(id))
  if (!checked.ok) return checked
  const { range, asOf, timeZone, hiddenSourceLabels, filters } = shared.value
  return { ok: true, value: { projectId: checked.value, range, asOf, timeZone, hiddenSourceLabels, filters } }
}

export function checkProjectViewRequest(params: unknown): Checked<ProjectViewRequest> {
  return checkProjectScope(params)
}

/* ------------------------------------------------------------ the project -- */

/** What the index holds, as the service reads it. */
export interface ProjectInputs {
  readonly entries: readonly ScanIndexEntry[]
  readonly projects: readonly Project[]
}

/** One run of the project inside the window, and whether the scope shows it. */
export interface ScopedRun {
  readonly entry: ScanIndexEntry
  readonly visible: boolean
}

export interface ProjectScope {
  readonly project: Project
  readonly window: DateRangeValue
  /** The project's runs inside the window, newest first. */
  readonly runs: readonly ScopedRun[]
}

const newestFirst = (a: ScanIndexEntry, b: ScanIndexEntry): number => b.startedAt - a.startedAt || (a.runId < b.runId ? -1 : 1)

/** The project, the window the range gives and the project's runs in it; `not-found` for an unknown id. */
export function projectScopeOf(request: QueryScope & { readonly projectId: ProjectId; readonly range: TimeRangeKey }, inputs: ProjectInputs): Checked<ProjectScope> {
  const project = inputs.projects.find((p) => p.id === request.projectId)
  if (project === undefined) return { ok: false, error: { kind: 'not-found', what: 'project', id: request.projectId } }
  const { earliest, latest } = spanOf(inputs.entries)
  const window = windowOf(request.range, Number(request.asOf), request.timeZone, earliest, latest)
  const hidden = new Set(request.hiddenSourceLabels)
  const runs: ScopedRun[] = []
  for (const entry of inputs.entries) {
    if (entry.projectId !== project.id) continue
    const t = Number(entry.startedAt)
    if (t < window.start || t >= window.end) continue
    runs.push({ entry, visible: !hidden.has(entry.sourceLabel) && request.filters.every((f) => passes(entry, f)) })
  }
  runs.sort((a, b) => newestFirst(a.entry, b.entry))
  return { ok: true, value: { project, window, runs } }
}

/* --------------------------------------------------------------- the view -- */

const share = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10)

/** Runs by model family, biggest first. */
function modelSharesOf(entries: readonly ScanIndexEntry[]): ModelShare[] {
  const families = new Map<string, { models: Set<string>; count: number }>()
  for (const e of entries) {
    const family = modelFamilyOf(e.primaryModel)
    const held = families.get(family) ?? { models: new Set<string>(), count: 0 }
    held.models.add(e.primaryModel)
    held.count += 1
    families.set(family, held)
  }
  return [...families]
    .map(([family, f]) => ({ family, models: [...f.models].sort(), runCount: f.count, sharePercent: share(f.count, entries.length) }))
    .sort((a, b) => b.runCount - a.runCount || (a.family < b.family ? -1 : 1))
}

/** Tool steps by category, every category with a count. */
function toolSharesOf(entries: readonly ScanIndexEntry[]): ToolShare[] {
  const counts = new Map<ToolCategory, number>()
  let total = 0
  for (const e of entries) {
    for (const category of TOOL_CATEGORIES) {
      const n = e.toolCounts[category]
      counts.set(category, (counts.get(category) ?? 0) + n)
      total += n
    }
  }
  return TOOL_CATEGORIES.flatMap((category) => {
    const count = counts.get(category) ?? 0
    return count === 0 ? [] : [{ category, count, sharePercent: share(count, total) }]
  })
}

export function projectViewOf(request: ProjectViewRequest, inputs: ProjectInputs): Checked<ProjectView> {
  const scope = projectScopeOf(request, inputs)
  if (!scope.ok) return scope
  const { project, window, runs } = scope.value
  const shown = runs.filter((r) => r.visible).map((r) => r.entry)

  let wall = 0
  let active = 0
  let tokens = 0
  const costs: CostEstimate[] = []
  for (const e of shown) {
    wall += e.wallDuration
    active += e.activeDuration
    tokens += e.tokensTotal
    costs.push(e.costEstimate)
  }
  const galaxyRuns: GalaxyRun[] = runs.map((r) => ({ row: indexRowOf(r.entry), visible: r.visible }))

  return {
    ok: true,
    value: {
      project,
      range: request.range,
      window,
      totals: {
        runCount: shown.length,
        wallDuration: duration(wall),
        activeDuration: duration(active),
        tokensTotal: tokens,
        costEstimate: sumCostEstimates(costs),
      },
      costBreakdown: {
        byKind: sumCostLines(shown.flatMap((entry) => entry.costBreakdown?.byKind ?? [])),
        byModel: sumCostLines(shown.flatMap((entry) => entry.costBreakdown?.byModel ?? [])),
      },
      byModel: modelSharesOf(shown),
      byTool: toolSharesOf(shown),
      runs: galaxyRuns,
    },
  }
}
