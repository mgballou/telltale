// The Project drawer's runs table: every shown run of the project, newest first at open, sorting
// by each of its seven columns. A row lights its dot in the galaxy while the pointer is on it, and
// a click, or Enter on the selected row, opens the run.
//
// Each row is two lines tall, so a long title, a model name or `$X+ (N unpriced)` can wrap in a
// narrow drawer, and only the rows on show are in the page. A run with no measured tokens or cost
// reads `—` with the reason as its title, and sorts last both ways.
//
// The sort, the scroll and the opened run are kept in `place`, which the app holds while a run is open.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'

import { NO_RUNS_TEXT } from '@/components/filter-bar'
import type { Narrowing } from '@/components/filter-bar'
import { Table } from '@/components/table/table'
import type { SortDirection, TableColumn, TableProps } from '@/components/table/table'
import { durationText } from '@/lib/time-format'
import { costText, tokensExact, tokensShort } from '@/lib/usage-format'

import type { IndexRow, ProjectView } from '../reader/api'

/** Two 12px lines at 1.4, 5px of padding above and below, and the hairline. */
const RUN_ROW_HEIGHT = 45

/** Where the table was left: what coming back from a run restores. */
export interface RunsTablePlace {
  readonly projectId: string
  readonly range: ProjectView['range']
  readonly narrowing: Narrowing
  readonly sort: { readonly columnId: string; readonly direction: SortDirection }
  readonly scrollTop: number
  readonly runId: string | null
}

export interface RunsTableProps {
  readonly view: ProjectView | null
  readonly place: RefObject<RunsTablePlace | null>
  readonly narrowing: Narrowing
  /** The run under the pointer, for the galaxy to ring; null off the rows. Keep it stable. */
  readonly onHoverRun: (runId: string | null) => void
  readonly onOpenRun: (runId: string) => void
}

const DAY_CLOCK = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
const THIS_YEAR = new Intl.DateTimeFormat('en-US', DAY_CLOCK)
const OTHER_YEAR = new Intl.DateTimeFormat('en-US', { ...DAY_CLOCK, year: 'numeric' })

/** `Nov 20 21:39`, or `Nov 20, 2025 21:39` for another year. */
function startedText(startedAt: number): string {
  const sameYear = new Date(startedAt).getFullYear() === new Date().getFullYear()
  const parts = (sameYear ? THIS_YEAR : OTHER_YEAR).formatToParts(startedAt)
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('month')} ${part('day')}${sameYear ? '' : `, ${part('year')}`} ${part('hour')}:${part('minute')}`
}

/** At most two lines, with the whole text or a reason as the title. */
function Cell({ children, title, dim = false }: { readonly children: ReactNode; readonly title?: string; readonly dim?: boolean }) {
  return (
    <span className={`line-clamp-2 break-words whitespace-normal${dim ? ' text-rx-dim' : ''}`} title={title}>
      {children}
    </span>
  )
}

function Cost({ row: { costEstimate: cost } }: { readonly row: IndexRow }) {
  const { kind, value, note } = costText(cost)
  if (cost.kind === 'priced') return value
  return kind === 'none' ? <Cell title={cost.why} dim>—</Cell> : <Cell title={cost.why}>{value} ({note})</Cell>
}

/** Dollars to sort by: a part price counts for what it has, and no price at all is null. */
function costKey({ costEstimate: cost }: IndexRow): number | null {
  if (cost.kind === 'priced') return cost.dollars
  return cost.kind === 'unpriced' ? (cost.partialDollars ?? null) : null
}

// Widths follow the drawer (`cqw`): at its 480px least the text columns wrap, so TITLE keeps some room.
const COLUMNS: readonly TableColumn<IndexRow>[] = [
  { id: 'started', header: 'STARTED', width: 'clamp(67px, calc(24cqw - 56px), 108px)', sortable: true, sortKey: (r) => r.startedAt, renderCell: (r) => <Cell>{startedText(r.startedAt)}</Cell> },
  { id: 'title', header: 'TITLE', sortable: true, sortKey: (r) => r.title, renderCell: (r) => <Cell title={r.title}>{r.title}</Cell> },
  { id: 'model', header: 'MODEL', width: 'clamp(68px, 12cqw, 96px)', sortable: true, sortKey: (r) => r.primaryModel, renderCell: (r) => <Cell title={r.primaryModel}>{r.primaryModel}</Cell> },
  { id: 'source', header: 'SOURCE', width: 'clamp(62px, 11cqw, 82px)', sortable: true, sortKey: (r) => r.sourceLabel, renderCell: (r) => <Cell title={r.sourceLabel}>{r.sourceLabel}</Cell> },
  { id: 'wall', header: 'WALL', align: 'right', width: 'clamp(61px, 10.2cqw, 74px)', sortable: true, sortKey: (r) => r.wallDuration, renderCell: (r) => <Cell>{durationText(r.wallDuration)}</Cell> },
  {
    id: 'tokens', header: 'TOKENS', align: 'right', width: 'clamp(62px, 10.5cqw, 76px)', sortable: true,
    sortKey: (r) => (r.unmeasuredTokens === undefined ? r.tokensTotal : null),
    renderCell: (r) => r.unmeasuredTokens === undefined
      ? <Cell title={tokensExact(r.tokensTotal)}>{tokensShort(r.tokensTotal)}</Cell>
      : <Cell title={r.unmeasuredTokens.why} dim>—</Cell>,
  },
  { id: 'cost', header: 'EST.$', align: 'right', width: 'clamp(90px, 15cqw, 108px)', sortable: true, sortKey: costKey, renderCell: (r) => <Cost row={r} /> },
]

const NEWEST_FIRST: RunsTablePlace['sort'] = { columnId: 'started', direction: 'desc' }
const NO_RUNS: readonly IndexRow[] = []
const runIdOf = (row: IndexRow): string => row.runId

function LoadedRuns({ view, place, narrowing, onHoverRun, onOpenRun }: RunsTableProps & { readonly view: ProjectView }) {
  const rows = useMemo(() => view.runs.filter((run) => run.visible).map((run) => run.row), [view])
  const [start] = useState((): RunsTablePlace => {
    const left = place.current?.projectId === view.project.id ? place.current : null
    return {
      projectId: view.project.id,
      range: view.range,
      narrowing,
      sort: left?.sort ?? NEWEST_FIRST,
      // Another range, or another set of filters, has other rows, so it starts at its top.
      scrollTop: left?.range === view.range && left.narrowing === narrowing ? left.scrollTop : 0,
      runId: left?.runId ?? null,
    }
  })
  const [sort, setSort] = useState(start.sort)
  const [toTop, setToTop] = useState<NonNullable<TableProps<IndexRow>['scrollTo']> | null>(null)
  const now = useRef(start)
  const keep = (change: Partial<RunsTablePlace>): void => {
    now.current = { ...now.current, ...change }
    place.current = now.current
  }
  useEffect(() => () => {
    onHoverRun(null)
  }, [onHoverRun])

  return (
    <Table
      columns={COLUMNS}
      focusKey="runs"
      rows={rows}
      getRowId={runIdOf}
      sort={sort}
      selectedRowId={start.runId}
      virtualize
      fixedRows
      rowHeight={RUN_ROW_HEIGHT}
      initialScrollTop={start.scrollTop}
      scrollTo={toTop}
      emptyMessage={view.runs.length > 0 ? NO_RUNS_TEXT : 'No runs in this time range.'}
      onScroll={(scrollTop) => {
        keep({ scrollTop })
      }}
      onSortChange={(columnId, direction) => {
        setSort({ columnId, direction })
        keep({ sort: { columnId, direction } })
        setToTop({ index: 0, key: `${columnId} ${direction}` })
      }}
      onRowHover={(row) => {
        onHoverRun(row?.runId ?? null)
      }}
      onRowSelect={(row) => {
        keep({ runId: row.runId })
      }}
      onRowClick={(row) => {
        keep({ runId: row.runId })
        onOpenRun(row.runId)
      }}
    />
  )
}

export function RunsTable({ view, ...rest }: RunsTableProps) {
  return (
    // As wide as the drawer: the table's own cell padding stands in for the drawer's.
    <section aria-label="Runs" className="@container -mx-4 min-h-[180px] flex-1 basis-0 border-t border-rx-border">
      <div className="h-full [&_td]:px-[5px] [&_th]:px-[5px] @min-[690px]:[&_td]:px-[10px] @min-[690px]:[&_th]:px-[10px]">
        {view === null
          ? <Table columns={COLUMNS} rows={NO_RUNS} getRowId={runIdOf} loading emptyMessage="" />
          : <LoadedRuns key={`${view.project.id} ${view.range}`} view={view} {...rest} />}
      </div>
    </section>
  )
}
