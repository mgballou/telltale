// The gallery's Table section: a runs table, a step table with 3,120 generated rows,
// and the loading, empty and error states, for `node scripts/app-check.mjs table`. The readouts
// beside each table show what its callbacks last reported, so the check can read them.

import { useMemo, useState, type ReactNode } from 'react'

import { Table, type SortDirection, type TableColumn } from '@/components/table/table'
import { cn } from '@/lib/utils'

import { RUN_COLUMNS, RUN_ROW_COUNT, STATE_COLUMNS, STEP_COLUMNS, STEP_ROW_COUNT, type ColumnPlan } from './gallery-ids'
import {
  formatClock,
  formatCount,
  formatDollars,
  formatDuration,
  formatStarted,
  formatTokensShort,
  makeRuns,
  makeSteps,
  type GalleryRun,
  type GalleryStep,
  type ToolName,
} from './gallery-table-data'

type CellParts<Row> = Pick<TableColumn<Row>, 'renderCell'> & Partial<Pick<TableColumn<Row>, 'sortKey'>>

/** A plan column plus the parts that need React. */
function withCells<Row>(plan: readonly ColumnPlan[], parts: Record<string, CellParts<Row>>): TableColumn<Row>[] {
  return plan.map((p) => {
    const part = parts[p.id]
    if (part === undefined) throw new Error(`No cells for column ${p.id}`)
    return { ...p, ...part }
  })
}

const Dim = ({ children, title }: { children: ReactNode; title?: string }) => (
  <span className="text-rx-dim" {...(title !== undefined ? { title } : {})}>
    {children}
  </span>
)

function costCell(cost: GalleryRun['cost']): ReactNode {
  if (cost.kind === 'priced') return formatDollars(cost.dollars)
  // Unmeasured: `$X+ (N unpriced)` with a partial sum, else `—` with the reason.
  if (cost.partialDollars !== undefined) return `${formatDollars(cost.partialDollars)}+ (${String(cost.unpricedSteps)} unpriced)`
  return <Dim title={cost.reason}>—</Dim>
}

const RUN_CELLS: Record<string, CellParts<GalleryRun>> = {
  started: { renderCell: (r) => formatStarted(r.startedAt), sortKey: (r) => r.startedAt },
  title: { renderCell: (r) => <span className="line-clamp-2 whitespace-normal">{r.title}</span> },
  model: { renderCell: (r) => r.model, sortKey: (r) => r.model },
  source: { renderCell: (r) => r.source, sortKey: (r) => r.source },
  wall: { renderCell: (r) => formatDuration(r.wall), sortKey: (r) => r.wall },
  tokens: { renderCell: (r) => formatTokensShort(r.tokens), sortKey: (r) => r.tokens },
  cost: {
    renderCell: (r) => costCell(r.cost),
    sortKey: (r) => (r.cost.kind === 'priced' ? r.cost.dollars : (r.cost.partialDollars ?? -1)),
  },
}

const TOOL_DOT: Record<ToolName, string> = {
  Read: 'bg-tool-read',
  Command: 'bg-tool-command',
  Edit: 'bg-tool-edit',
  Web: 'bg-tool-web',
  Agent: 'bg-tool-agent',
}

function toolCell(step: GalleryStep): ReactNode {
  // A wait is text only, never a dot.
  if (step.tool === null) return '– – Wait'
  return (
    <span className="inline-flex items-center gap-[8px]">
      <span aria-hidden className={cn('inline-block size-[8px] rounded-full', TOOL_DOT[step.tool])} />
      {step.tool}
    </span>
  )
}

const STEP_CELLS: Record<string, CellParts<GalleryStep>> = {
  sequence: { renderCell: (s) => (s.sequence === null ? '—' : formatCount(s.sequence)), sortKey: (s) => s.order },
  time: { renderCell: (s) => formatClock(s.startedAt), sortKey: (s) => s.startedAt },
  tool: { renderCell: toolCell, sortKey: (s) => s.tool ?? 'Wait' },
  cost: {
    // A wait's dash takes the row's red like its other cells; an unpriced step's is dim with a reason.
    renderCell: (s) => (s.kind === 'wait' ? '—' : s.costShare === null ? <Dim title="No price for this model">—</Dim> : formatDollars(s.costShare)),
    sortKey: (s) => s.costShare ?? -1,
  },
  tokens: { renderCell: (s) => (s.tokens === null ? '—' : formatCount(s.tokens)), sortKey: (s) => s.tokens ?? -1 },
  // A failed step keeps plain text; the Table's error tone adds the faint marker.
  summary: { renderCell: (s) => s.summary },
}

const stepTone = (s: GalleryStep) => (s.kind === 'wait' ? 'wait' : s.isError ? 'error' : 'default')

function Readout({ id, label, value }: { id: string; label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-[var(--rx-space-md)] font-mono text-micro text-rx-dim">
      <span>{label}</span>
      <span data-testid={id} className="text-rx-fg">
        {value}
      </span>
    </div>
  )
}

function Caption({ children }: { children: ReactNode }) {
  return <span className="font-mono text-micro font-normal text-rx-dim">{children}</span>
}

function Frame({ id, height, children }: { id: string; height: number; children: ReactNode }) {
  return (
    <div data-gallery-id={id} data-testid={id} className="overflow-hidden rounded-md border border-rx-border" style={{ height }}>
      {children}
    </div>
  )
}

const sortLabel = (columnId: string, direction: SortDirection) => `${columnId} ${direction}`

export function TableGallery() {
  const runs = useMemo(() => makeRuns(RUN_ROW_COUNT), [])
  const steps = useMemo(() => makeSteps(STEP_ROW_COUNT), [])
  const runColumns = useMemo(() => withCells(RUN_COLUMNS, RUN_CELLS), [])
  const stepColumns = useMemo(() => withCells(STEP_COLUMNS, STEP_CELLS), [])
  const stateColumns = useMemo(() => withCells(STATE_COLUMNS, STEP_CELLS), [])
  const errorRows = useMemo(() => steps.slice(76, 80), [steps])

  // The runs table is controlled, as the Project screen will hold its sort; it opens newest first.
  const [runSort, setRunSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: 'started', direction: 'desc' })
  const [hoveredRun, setHoveredRun] = useState<string | null>(null)
  const [openedRun, setOpenedRun] = useState<string | null>(null)
  const [stepSort, setStepSort] = useState('none')
  const [openedStep, setOpenedStep] = useState<string | null>(null)
  const [openCount, setOpenCount] = useState(0)

  return (
    <div className="flex flex-col gap-[var(--rx-space-lg)]">
      <div className="grid grid-cols-[820px_1fr] gap-[var(--rx-space-lg)]">
        <div className="flex flex-col gap-[var(--rx-space-xs)]">
          <Caption>runs · 04 · {String(runs.length)} rows · controlled sort · TITLE wraps</Caption>
          <Frame id="table-runs" height={360}>
            <Table
              columns={runColumns}
              rows={runs}
              getRowId={(r) => r.id}
              sort={runSort}
              selectedRowId={runs[0]?.id ?? null}
              hoveredRowId={hoveredRun}
              emptyMessage="No runs in this time range."
              onSortChange={(columnId, direction) => {
                setRunSort({ columnId, direction })
              }}
              onRowHover={(r) => {
                setHoveredRun(r?.id ?? null)
              }}
              onRowClick={(r) => {
                setOpenedRun(r.id)
              }}
            />
          </Frame>
        </div>
        <div className="flex flex-col gap-[var(--rx-space-xs)] pt-[20px]">
          <Readout id="table-runs-sort" label="sort" value={sortLabel(runSort.columnId, runSort.direction)} />
          <Readout id="table-runs-hovered" label="hovered" value={hoveredRun ?? 'none'} />
          <Readout id="table-runs-opened" label="opened" value={openedRun ?? 'none'} />
        </div>
      </div>

      <div className="grid grid-cols-[820px_1fr] gap-[var(--rx-space-lg)]">
        <div className="flex flex-col gap-[var(--rx-space-xs)]">
          <Caption>steps · 06 · {formatCount(steps.length)} rows · virtual · own sort</Caption>
          <Frame id="table-steps" height={480}>
            <Table
              columns={stepColumns}
              rows={steps}
              getRowId={(s) => s.id}
              virtualize
              rowTone={stepTone}
              emptyMessage="No steps in this run."
              onSortChange={(columnId, direction) => {
                setStepSort(sortLabel(columnId, direction))
              }}
              onRowClick={(s) => {
                setOpenedStep(s.id)
                setOpenCount((n) => n + 1)
              }}
            />
          </Frame>
        </div>
        <div className="flex flex-col gap-[var(--rx-space-xs)] pt-[20px]">
          <Readout id="table-steps-count" label="rows" value={formatCount(steps.length)} />
          <Readout id="table-steps-sort" label="sort" value={stepSort} />
          <Readout id="table-steps-opened" label="opened" value={openedStep ?? 'none'} />
          <Readout id="table-steps-open-count" label="row actions" value={String(openCount)} />
        </div>
      </div>

      <div className="grid grid-cols-3 gap-[var(--rx-space-lg)]">
        <div className="flex flex-col gap-[var(--rx-space-xs)]">
          <Caption>loading</Caption>
          <Frame id="table-loading" height={250}>
            <Table columns={stateColumns} rows={[]} getRowId={(s) => s.id} loading emptyMessage="No steps in this run." />
          </Frame>
        </div>
        <div className="flex flex-col gap-[var(--rx-space-xs)]">
          <Caption>empty</Caption>
          <Frame id="table-empty" height={250}>
            <Table columns={stateColumns} rows={[]} getRowId={(s) => s.id} emptyMessage="No steps in this run." />
          </Frame>
        </div>
        <div className="flex flex-col gap-[var(--rx-space-xs)]">
          <Caption>error · a later page failed</Caption>
          <Frame id="table-error" height={250}>
            <Table
              columns={stateColumns}
              rows={errorRows}
              getRowId={(s) => s.id}
              rowTone={stepTone}
              error="Could not read steps 81 to 160. The log file is locked."
              emptyMessage="No steps in this run."
            />
          </Frame>
        </div>
      </div>
    </div>
  )
}
