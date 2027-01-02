// The Index: every project's galaxy, one dot
// per run, from `getIndexView` for the top bar's range. It asks again on `index-changed`, so a
// first scan fills the field in as it goes.
//
//   IndexScreen
//   ├─ LegendRail (left 220 px): est. $, tokens, models, size key, sources
//   ├─ FilterBar (36 px, only while a search filter is on): removable chips and Reset
//   ├─ GalaxyField mode='index'
//   │  ├─ "Scanning logs…" and the count while a scan runs (centered until a dot lands, then in the corner)
//   │  ├─ the empty prompts: no sources, or no runs match
//   │  ├─ the error banner
//   │  ├─ the hint for the pointer, or for the keys while they are in use, bottom right
//   │  └─ the run tooltip on hover, est. $ first
//   └─ TimeStrip (bottom 72 px): runs per day and the brush
//
// The range tab, the strip's brush and the filter chips make one `getIndexView` request; its reply
// feeds the rail, the field and the strip alike, so the rail's totals follow the brush.
// While the search palette shows matches, the field and the strip ring them and gray the rest.

import { instant } from 'agent-logs'
import type { CostEstimate } from 'agent-logs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'

import { Button } from '@/components/primitives/button'
import { FilterBar, NO_RUNS_TEXT } from '@/components/filter-bar'
import type { FilterBarChip } from '@/components/filter-bar'
import { LegendRail, railItemsOf, rangeLabelOf } from '@/components/legend-rail'
import { ScanCount } from '@/components/scan-count'
import { failureText } from '@/lib/error-text'
import { searchKeys } from '@/lib/platform'

import { GalaxyField } from '../galaxy/galaxy-field'
import type { SearchMatches, ViewMeta } from '../galaxy/galaxy-scene'
import { useRunTooltip } from '../galaxy/run-tooltip'
import type { ApiError, IndexFilter, IndexView, ReaderClient, SearchResult, TimeRangeKey } from '../reader/api'
import type { SearchScope } from '../search/use-search'
import { brushForRequest } from '../strip/strip-layout'
import type { DayPick } from '../strip/strip-layout'
import type { StripMeta, StripSearch } from '../strip/strip-scene'
import { TimeStrip } from '../strip/time-strip'

export const indexHint = (): string => `scroll to zoom · F snap · ${searchKeys()} search`
export const SCANNING_TEXT = 'Scanning logs…'
export const NO_SOURCES_TEXT = 'No sources configured — open Sources to add log folders'
export { NO_RUNS_TEXT }
/** The rail's cost before the first reply; it shows the Loading `—`, never this. */
const NO_COST: CostEstimate = { kind: 'unmeasured', priceTableVersion: '', why: 'loading' }

interface Shown {
  readonly view: IndexView
  readonly meta: ViewMeta
  /** The request's `asOf`: the strip's check asks `getIndexView` again with it. */
  readonly asOf?: number
  /** The range, filters and hidden sources it was asked with. */
  readonly scope?: SearchScope
}

export interface IndexState {
  readonly shown: Shown | null
  readonly error: ApiError | null
  /** A scan is running, from scan events or the reader's initial status. */
  readonly scanning: boolean
  /** A scan ended and the view requested after it is still pending. */
  readonly refreshingAfterScan: boolean
}

/** Which prompt the field shows, if any (Loading, Empty). */
export type FieldPrompt = 'scanning' | 'no-sources' | 'all-hidden' | 'no-runs' | null

export function promptOf(state: IndexState): FieldPrompt {
  const view = state.shown?.view
  const pending = state.scanning || state.refreshingAfterScan
  if (view === undefined) return pending ? 'scanning' : null
  let total = 0
  let visible = 0
  for (const g of view.projectGalaxies) {
    total += g.totalRuns
    visible += g.visibleRuns
  }
  if (total === 0 && pending) return 'scanning'
  if (view.sourceGroups.length === 0) return 'no-sources'
  if (view.sourceGroups.every((group) => !group.enabled)) return 'all-hidden'
  if (visible === 0) return 'no-runs'
  return null
}

const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

const NO_HIDDEN: readonly string[] = []
const NO_FILTERS: readonly IndexFilter[] = []

/**
 * `getIndexView` for `range`, the strip's picked days and the filter chips, asked again on
 * `index-changed`; a newer ask drops the older reply. A pick the reader refuses (its days left the
 * range), or one whose ask fails, calls `onBadPick`.
 */
export function useIndexView(
  client: ReaderClient | null,
  range: TimeRangeKey,
  pick: DayPick | null = null,
  onBadPick?: () => void,
  filters: readonly IndexFilter[] = NO_FILTERS,
  hiddenSourceLabels: readonly string[] = NO_HIDDEN,
): IndexState {
  const [state, setState] = useState<IndexState>({ shown: null, error: null, scanning: false, refreshingAfterScan: false })
  const badPickRef = useRef(onBadPick)
  useEffect(() => {
    badPickRef.current = onBadPick
  }, [onBadPick])
  // The filters by value: a new array holding the same filters asks nothing new.
  const filtersRef = useRef(filters)
  useEffect(() => {
    filtersRef.current = filters
  })
  const filtersKey = JSON.stringify(filters)
  const firstDay = pick?.firstDay ?? null
  const lastDay = pick?.lastDay ?? null
  // Dropping a failed pick triggers an automatic `brush: null` re-ask; keep the failed brush's
  // error visible across that fallback so the person sees why the brush snapped back, then clear it
  // on the next good ask.
  const droppedPickRef = useRef<{ readonly range: TimeRangeKey; readonly filtersKey: string } | null>(null)

  useEffect(() => {
    if (client === null) return
    let live = true
    let asked = 0
    let inFlight: AbortController | null = null
    // Events take precedence over replies in flight at a scan boundary.
    let scanningFromEvent: boolean | undefined
    let receivedView = false
    const fallback =
      firstDay === null &&
      lastDay === null &&
      droppedPickRef.current?.range === range &&
      droppedPickRef.current.filtersKey === filtersKey
    droppedPickRef.current = null
    let preserveError = fallback

    const ask = (): void => {
      asked += 1
      const mine = asked
      const keepError = preserveError
      preserveError = false
      inFlight?.abort()
      const controller = new AbortController()
      inFlight = controller
      const asOf = Date.now()
      const zone = timeZone()
      const days = firstDay === null || lastDay === null ? null : { firstDay, lastDay }
      const request = { range, brush: brushForRequest(days, range, asOf, zone), asOf: instant(asOf), timeZone: zone, hiddenSourceLabels, filters: filtersRef.current }
      void client.getIndexView(request, { signal: controller.signal }).then((reply) => {
        if (!live || mine !== asked) return
        inFlight = null
        if (!reply.ok) {
          if (reply.error.kind === 'cancelled') return
          if (reply.error.kind === 'invalid-request' && reply.error.field === 'brush' && request.brush !== null) {
            badPickRef.current?.()
            return
          }
          if (request.brush !== null) droppedPickRef.current = { range, filtersKey }
          setState((s) => ({ ...s, error: reply.error, refreshingAfterScan: false }))
          // The brush it carried was never applied: drop the pick, so the same days can be picked again.
          if (request.brush !== null) badPickRef.current?.()
          return
        }
        receivedView = true
        const scanning = scanningFromEvent ?? reply.meta.scanning
        const meta: ViewMeta = { range, indexVersion: reply.meta.indexVersion, scanning }
        setState((s) => ({
          shown: { view: reply.value, meta, asOf, scope: { range, filters: request.filters, hiddenSourceLabels } },
          error: keepError ? s.error : null,
          scanning,
          refreshingAfterScan: false,
        }))
      })
    }

    const stop = client.subscribe((event) => {
      switch (event.kind) {
        case 'index-changed':
          ask()
          return
        case 'scan-started':
          scanningFromEvent = true
          setState((s) => ({ ...s, scanning: true }))
          return
        case 'scan-finished':
          scanningFromEvent = false
          setState((s) => ({ ...s, scanning: false, refreshingAfterScan: true }))
          ask()
          return
        default:
          return
      }
    })
    void client.getScanStatus({}).then((reply) => {
      if (live && !receivedView && scanningFromEvent === undefined && reply.ok) setState((s) => ({ ...s, scanning: reply.value !== null }))
    })
    ask()
    return () => {
      live = false
      inFlight?.abort()
      stop()
    }
  }, [client, range, firstDay, lastDay, filtersKey, hiddenSourceLabels])

  return state
}

function Prompt({ children }: { readonly children: ReactNode }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center" data-testid="galaxy-prompt">
      <div className="pointer-events-auto flex flex-col items-center gap-[var(--rx-space-sm)] text-center font-mono text-data text-rx-dim">{children}</div>
    </div>
  )
}

/** Centered until a dot lands, then in the corner. One element in both places, so the count does not start over. */
function ScanNote({ client, corner }: { readonly client: ReaderClient | null; readonly corner: boolean }) {
  return (
    <div
      className={
        corner
          ? 'pointer-events-none absolute top-[var(--rx-space-sm)] left-8 flex flex-col gap-0.5 font-mono text-micro text-rx-dim'
          : 'pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-[var(--rx-space-sm)] text-center font-mono text-data text-rx-dim'
      }
      data-testid={corner ? undefined : 'galaxy-prompt'}
    >
      <span data-testid={corner ? 'galaxy-scanning' : undefined}>{SCANNING_TEXT}</span>
      <ScanCount client={client} besideTotals={corner} />
    </div>
  )
}

/** The search palette's newest reply while it is open with a query. */
export interface IndexSearch {
  readonly seq: number
  readonly result: SearchResult
}

export interface IndexScreenProps {
  readonly client: ReaderClient | null
  readonly range: TimeRangeKey
  readonly onOpenSources: () => void
  /** The filters the search palette added, sent with `getIndexView`. */
  readonly filters?: readonly IndexFilter[]
  /** The same filters as the bar's chips. */
  readonly chips?: readonly FilterBarChip[]
  readonly onRemoveChip?: (id: string) => void
  readonly onResetFilters?: () => void
  /** The unchecked source labels. The App owns them, since Project and Compare read them; left out, the screen keeps its own. */
  readonly hiddenSources?: readonly string[]
  readonly onHiddenSources?: (labels: readonly string[]) => void
  readonly search?: IndexSearch | null
  readonly onOpenProject?: (id: string) => void
  /** The project the arrow keys are on, which outlives this screen while a project is open. */
  readonly cursor?: RefObject<string | null>
  /** Each reply the screen shows and what it was asked with, so the palette can list the newest runs without asking. */
  readonly onView?: (view: IndexView, scope: SearchScope) => void
}

const NO_CHIPS: readonly FilterBarChip[] = []
const NOTHING = (): void => undefined

export function IndexScreen({
  client,
  range,
  onOpenSources,
  filters = NO_FILTERS,
  chips = NO_CHIPS,
  onRemoveChip = NOTHING,
  onResetFilters = NOTHING,
  hiddenSources,
  onHiddenSources,
  search = null,
  onOpenProject,
  cursor,
  onView,
}: IndexScreenProps) {
  // The strip's picked days belong to the range they were picked in; a new range shows all of it.
  const [picked, setPicked] = useState<{ readonly range: TimeRangeKey; readonly pick: DayPick } | null>(null)
  const pick = picked?.range === range ? picked.pick : null
  const dropPick = useCallback(() => {
    setPicked(null)
  }, [])
  const [ownHidden, setOwnHidden] = useState(NO_HIDDEN)
  const hidden = hiddenSources ?? ownHidden
  const setHidden = onHiddenSources ?? setOwnHidden
  const unchecked = useMemo(() => new Set(hidden), [hidden])
  const state = useIndexView(client, range, pick, dropPick, filters, hidden)
  const onPick = useCallback(
    (next: DayPick | null) => {
      setPicked(next === null ? null : { range, pick: next })
    },
    [range],
  )
  const prompt = promptOf(state)
  const { onHoverRun, tooltip } = useRunTooltip()
  // Each prompt change is a mark, so a check sees "Scanning logs…" even when it came and went
  // before the check looked.
  useEffect(() => {
    performance.mark('runs:index-prompt', { detail: { prompt, scanning: state.scanning } })
  }, [prompt, state.scanning])
  const view = state.shown?.view ?? null
  const onViewRef = useRef(onView)
  useEffect(() => {
    onViewRef.current = onView
  }, [onView])
  const shown = state.shown
  useEffect(() => {
    if (shown?.scope !== undefined) onViewRef.current?.(shown.view, shown.scope)
  }, [shown])
  const fieldSearch = useMemo<SearchMatches | null>(() => (search === null ? null : { seq: search.seq, runIds: new Set(search.result.matchedRunIds) }), [search])
  const stripSearch = useMemo<StripSearch | null>(
    () => (search === null ? null : { seq: search.seq, byDay: new Map(search.result.matchedByDay.map((d) => [Number(d.date), d.count])) }),
    [search],
  )
  const rail = useMemo(() => (view === null ? null : railItemsOf(view, unchecked)), [view, unchecked])
  const meta = useMemo<ViewMeta>(() => state.shown?.meta ?? { range, indexVersion: 0, scanning: state.scanning }, [state.shown, range, state.scanning])
  const stripMeta = useMemo<StripMeta | null>(
    () => (state.shown === null ? null : { range: state.shown.view.range, indexVersion: state.shown.meta.indexVersion, asOf: state.shown.asOf ?? 0 }),
    [state.shown],
  )

  let runs = 0
  for (const g of view?.projectGalaxies ?? []) runs += g.totalRuns
  const projects = view?.projectGalaxies.length ?? 0
  const ariaLabel = `All projects: ${String(projects)} projects, ${String(runs)} runs`

  return (
    <div
      className="grid h-full min-h-0 grid-cols-[220px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_72px] bg-rx-bar"
      data-testid="screen-index"
      data-prompt={prompt ?? ''}
      data-scanning={state.scanning ? 'true' : 'false'}
    >
      <aside className="min-h-0 overflow-y-auto border-r border-rx-border bg-rx-bar p-[14px]" data-testid="index-rail" aria-label="Run filters and legend">
        <LegendRail
          rangeLabel={rangeLabelOf(range)}
          visibleCost={view?.visibleCostEstimate ?? NO_COST}
          visibleTokens={view?.visibleTokens ?? 0}
          modelBuckets={rail?.models ?? []}
          sourceGroups={rail?.sources ?? []}
          loading={view === null || prompt === 'scanning'}
          onToggleSource={(label, enabled) => {
            const others = hidden.filter((l) => l !== label)
            setHidden(enabled ? others : [...others, label])
          }}
        />
      </aside>
      <div className="flex min-h-0 min-w-0 flex-col">
        <FilterBar chips={chips} onRemoveChip={onRemoveChip} onResetAll={onResetFilters} />
        <div className="relative min-h-0 flex-1">
        <GalaxyField
          mode="index"
          view={view}
          meta={meta}
          fitKey={meta.range}
          ariaLabel={ariaLabel}
          search={fieldSearch}
          onHoverRun={onHoverRun}
          onSnapProject={(project) => onOpenProject?.(project.id)}
          startAt={cursor?.current ?? null}
          onCursor={(id) => {
            if (cursor !== undefined) cursor.current = id
          }}
          hint={prompt === null ? indexHint() : null}
        >
          {state.error !== null ? (
            <div
              className="absolute inset-x-0 top-0 border-b border-[var(--rx-bad)] bg-rx-panel px-[var(--rx-space-md)] py-1 font-mono text-micro text-[var(--rx-bad)]"
              role="alert"
              data-testid="galaxy-error"
            >
              {failureText('Your runs did not load.', 'Pick another range to try again, or wait: the next scan tries by itself.', state.error)}
            </div>
          ) : null}
          {/* It stays until the totals of a scan that ended are on screen. */}
          {prompt === 'scanning' || (prompt === null && (state.scanning || state.refreshingAfterScan)) ? <ScanNote client={client} corner={prompt === null} /> : null}
          {prompt === 'no-sources' ? (
            <Prompt>
              <span>{NO_SOURCES_TEXT}</span>
              <span data-testid="galaxy-add-sources">
                <Button onClick={onOpenSources}>Add log folders</Button>
              </span>
            </Prompt>
          ) : null}
          {prompt === 'all-hidden' ? (
            <Prompt>
              <span className="bg-rx-field px-2">showing 0 of {view?.sourceGroups.length} sources · all hidden</span>
              <Button onClick={() => { setHidden(NO_HIDDEN) }}>Reset</Button>
            </Prompt>
          ) : null}
          {prompt === 'no-runs' ? (
            <Prompt>
              <span>{NO_RUNS_TEXT}</span>
            </Prompt>
          ) : null}
        </GalaxyField>
        </div>
      </div>
      <div className="col-span-2 min-h-0 border-t border-rx-border bg-rx-bar" data-testid="index-strip" aria-label="Runs per day">
        <TimeStrip view={prompt === 'scanning' ? null : view} meta={stripMeta} timeZone={timeZone()} search={stripSearch} onPick={onPick} failure={state.error} />
      </div>
      {tooltip}
    </div>
  )
}
