// The record page's step table: every step and wait of the run in time order, sub-agents' steps
// among the main stream's, virtualized and paged as it scrolls. A wait row is red with no dot and
// no number. Clicking a row or moving with Up and Down selects it everywhere, and a selection made
// elsewhere scrolls here.

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'

import { Button } from '@/components/primitives/button'
import { Checkbox } from '@/components/primitives/checkbox'
import { CrossMark } from '@/components/primitives/color-legend'
import { Table } from '@/components/table/table'
import type { TableColumn } from '@/components/table/table'
import { durationText } from '@/lib/time-format'
import { costText } from '@/lib/usage-format'

import type { ReaderClient, RecordRow, RecordView } from '../reader/api'
import { agentNames } from '../river/model'
import { momentOf } from './controller'
import type { RecordController } from './controller'
import { failureFrom, failurePlace, goToFailure, streakText } from './failures'
import { rowIndexOf, RowPager } from './row-pager'
import { useSelection } from './use-selection'

/** A row the table has room for but the reader has not sent yet. */
type Item = RecordRow | { readonly kind: 'pending'; readonly index: number }

const idOf = (item: Item): string => (item.kind === 'step' ? item.step.id : item.kind === 'wait' ? item.wait.id : `pending:${String(item.index)}`)
const startOf = (item: Item): number | null => (item.kind === 'step' ? item.step.startedAt : item.kind === 'wait' ? item.wait.startedAt : null)

/** Rows read past the last in view, so a steady scroll finds them there. */
const AHEAD_ROWS = 200
/** The table follows playing at most this often. */
const PLAY_EVERY_MS = 100

const CATEGORY_LABEL = { Read: 'Read', Command: 'Command', Edit: 'Edit', Web: 'Web', Agent: 'Sub-agent', Other: 'Other' } as const

function columnsFor(view: RecordView, names: ReadonlyMap<string, string>): TableColumn<Item>[] {
  const root = view.run.rootSession.id
  const failed = new Map(view.failures.steps.map((f) => [f.id, f]))
  const days = new Date(view.run.startedAt).toDateString() !== new Date(view.run.endedAt).toDateString()
  const time = new Intl.DateTimeFormat('en-US', { ...(days ? { month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  const text = (item: Item, step: (s: Extract<Item, { kind: 'step' }>['step']) => ReactNode, wait: ReactNode): ReactNode => (item.kind === 'step' ? step(item.step) : item.kind === 'wait' ? wait : '')
  return [
    {
      id: 'sequence',
      header: '#',
      align: 'right',
      width: '76px',
      renderCell: (i) =>
        text(
          i,
          (s) =>
            s.isError ? (
              <span className="flex items-center justify-between">
                <CrossMark color="var(--rx-bad)" label="failed" />
                {s.sequenceIndex.toLocaleString('en-US')}
              </span>
            ) : (
              s.sequenceIndex.toLocaleString('en-US')
            ),
          '—',
        ),
    },
    {
      id: 'time',
      header: 'time',
      width: days ? '132px' : '84px',
      renderCell: (i) => {
        const at = startOf(i)
        return at === null ? '' : time.format(at).replace(',', '')
      },
    },
    {
      id: 'tool',
      header: 'tool',
      width: '112px',
      renderCell: (i) =>
        text(
          i,
          (s) => (
            <span className="inline-flex items-center gap-[6px]">
              <span aria-hidden="true" data-slot="tool-dot" className="inline-block size-[8px] shrink-0 rounded-full" style={{ background: `var(--rx-tool-${s.category.toLowerCase()})` }} />
              {CATEGORY_LABEL[s.category]}
            </span>
          ),
          '– – Wait',
        ),
    },
    { id: 'cost', header: 'Est. $', align: 'right', width: '84px', renderCell: (i) => text(i, (s) => costText(s.costShare).value, '—') },
    { id: 'tokens', header: 'tokens', align: 'right', width: '104px', renderCell: (i) => text(i, (s) => (s.tokenShare.kind === 'measured' ? s.tokenShareTotal.toLocaleString('en-US') : '—'), '—') },
    {
      id: 'summary',
      header: 'summary',
      renderCell: (i) =>
        i.kind === 'pending' ? (
          <span aria-label="Loading" className="inline-block h-[10px] w-1/2 rounded-sm bg-rx-hover align-middle" />
        ) : i.kind === 'wait' ? (
          `waited on you ${durationText(i.wait.duration)}`
        ) : (
          <span className="block max-w-[32vw] truncate">
            {i.step.sessionId === root ? null : <span className="text-rx-dim">{`${names.get(i.step.sessionId) ?? 'sub-agent'} · `}</span>}
            {i.step.isError && streakText(failed.get(i.step.id)) !== null ? <span data-testid="streak" className="text-bad">{`${streakText(failed.get(i.step.id)) ?? ''} · `}</span> : null}
            {i.step.summary}
          </span>
        ),
    },
  ]
}

const none = (): (() => void) => () => undefined

export interface StepTableProps {
  readonly client: ReaderClient | null
  readonly view: RecordView
  readonly controller: RecordController
}

/** The bar over the table of a run with failures: how many, the switch, and the way through them. */
function FailureBar({ view, controller, only, onOnly }: Omit<StepTableProps, 'client'> & { readonly only: boolean; readonly onOnly: (only: boolean) => void }) {
  const selection = useSelection(controller, PLAY_EVERY_MS)
  const { steps } = view.failures
  const place = failurePlace(steps, selection)
  const count = steps.length.toLocaleString('en-US')
  return (
    <div className="flex shrink-0 items-center gap-[12px] border-b border-rx-border px-[10px] py-[3px] font-mono text-data text-rx-fg" data-testid="failure-bar">
      <Checkbox id="failed-only" checked={only} label="Failed only" onCheckedChange={onOnly} />
      <span className="truncate text-rx-dim" data-testid="failure-count">{`${count} of ${view.run.stepCount.toLocaleString('en-US')} steps failed`}</span>
      <span className="ml-auto inline-flex shrink-0 items-center gap-[6px]">
        {place === null ? null : <span className="tabular-nums text-rx-dim" data-testid="failure-place">{`${place.toLocaleString('en-US')} of ${count}`}</span>}
        <Button size="sm" ariaLabel="Previous failure (P)" disabled={failureFrom(steps, selection, -1) === null} onClick={() => { goToFailure(controller, view, -1); }}>
          Previous (P)
        </Button>
        <Button size="sm" ariaLabel="Next failure (N)" disabled={failureFrom(steps, selection, 1) === null} onClick={() => { goToFailure(controller, view, 1); }}>
          Next (N)
        </Button>
      </span>
    </div>
  )
}

export function StepTable({ client, view, controller }: StepTableProps) {
  const [pager, setPager] = useState<RowPager | null>(null)
  const anyFailed = view.failures.steps.length > 0
  // The switch belongs to the run it was set on.
  const [onlyIn, setOnlyIn] = useState<string | null>(null)
  const only = anyFailed && onlyIn === view.run.id
  useEffect(() => controller.subscribe(({ what, source }) => {
    if (what === 'selection' && source === 'costs') setOnlyIn(null)
  }), [controller])
  useEffect(() => {
    const next = new RowPager(client, view, only)
    if (only) next.ensure(1)
    setPager(next)
    return () => {
      next.destroy()
    }
  }, [client, view, only])

  const version = useSyncExternalStore(pager?.subscribe ?? none, () => pager?.version ?? 0)
  const items = useMemo<Item[]>(
    () => (pager === null ? [] : Array.from({ length: pager.total }, (_, index) => pager.rows[index] ?? { kind: 'pending', index })),
    // `version` stands for the pager's rows.
    [pager, version],
  )
  const columns = useMemo(() => columnsFor(view, agentNames(view.subAgents)), [view])

  const selection = useSelection(controller, PLAY_EVERY_MS)
  // The pager says which rows are shown: it follows the switch by one render.
  const shownOnly = pager?.failedOnly ?? false
  // Among the failed steps alone, a step that did not fail has no row.
  const place = shownOnly ? failurePlace(view.failures.steps, selection) : null
  const index = selection === null || pager === null ? null : shownOnly ? (place === null ? null : place - 1) : rowIndexOf(selection, view.waits, pager.rows)
  useEffect(() => {
    if (selection === null || pager === null) return
    if (index === null) {
      if (!pager.failedOnly) pager.ensureThrough(selection.at)
    }
    else if (index >= pager.rows.length) pager.ensure(index + 1)
  }, [pager, selection, index])

  const select = (item: Item): void => {
    if (item.kind === 'step') controller.select(momentOf({ ...item.step, agent: item.step.sessionId === view.run.rootSession.id ? null : item.step.sessionId }), 'table')
    else if (item.kind === 'wait') controller.select({ kind: 'wait', id: item.wait.id, at: item.wait.startedAt }, 'table')
  }

  return (
    <div className="flex h-full w-full flex-col" data-testid="step-table" data-total={pager?.total ?? 0} data-loaded={pager?.rows.length ?? 0} data-failed-only={shownOnly}>
      {anyFailed ? <FailureBar view={view} controller={controller} only={only} onOnly={(on) => { setOnlyIn(on ? view.run.id : null); }} /> : null}
      <div className="min-h-0 flex-1">
      <Table<Item>
        columns={columns}
        rows={items}
        getRowId={idOf}
        virtualize
        fixedRows
        rowTone={(i) => (i.kind === 'wait' ? 'wait' : i.kind === 'step' && i.step.isError ? 'error' : 'default')}
        selectedRowId={selection?.id ?? null}
        scrollTo={selection === null || index === null ? null : { index, key: `${shownOnly ? 'failed ' : ''}${selection.id}`, align: controller.selectedBy === 'failures' ? 'center' : 'auto' }}
        emptyMessage="No tool calls recorded in this run"
        loading={pager === null}
        error={pager?.error ?? null}
        onRowClick={select}
        onRowSelect={select}
        onLastVisible={(last) => pager?.ensure(Math.min(pager.total, last + 1 + AHEAD_ROWS))}
      />
      </div>
    </div>
  )
}
