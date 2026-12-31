// The Project drawer's "Did it ship?" tab: every goal of the project, those that did not ship
// first. The reader finds the goals and gives each the answer of its own page (`getDeliveryList`);
// this groups and words them. Unknown splits by what is missing, and each group carries its count.
//
// Not shipped starts open and the rest closed, so a few refusals never sit among hundreds of
// Unknowns. With nothing refused, the first group that holds something opens instead.
//
// Asked only while the tab is open: over a long history the reply costs more than the rest of the
// screen. The open groups, the scroll and the opened goal are kept in `place` while a page is open.

import { commitId, sameCommit } from 'agent-logs'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'

import { NO_RUNS_TEXT } from '@/components/filter-bar'
import type { Narrowing } from '@/components/filter-bar'
import { Table } from '@/components/table/table'
import type { TableColumn } from '@/components/table/table'
import { countText, durationText } from '@/lib/time-format'
import { costText, tokensExact, tokensShort } from '@/lib/usage-format'
import { SIGN } from '../delivery/chain'
import { TONE_CLASS } from '../delivery/chain-list'
import { loadSaved } from '../delivery/goal-store'
import type { ProjectViewRequest, ReaderClient } from '../reader/api'
import type { DeliveryList, DeliveryRow, HandoffStep } from '../reader/delivery-types'

/** One line of 13px type and two of 12px, 5px of padding above and below, and the hairline. */
const GOAL_HEIGHT = 64
const GROUP_HEIGHT = 31

type GroupId = 'not-shipped' | `unknown-${HandoffStep}` | 'shipped'

/** Where the list was left: what coming back from a goal's page restores. */
export interface GoalsPlace {
  readonly projectId: string
  readonly range: ProjectViewRequest['range']
  readonly narrowing: Narrowing
  readonly open: readonly GroupId[]
  readonly scrollTop: number
  readonly goalId: string | null
}

export interface GoalsTabProps {
  readonly client: ReaderClient | null
  /** What the Project view was asked with; null until it answers. */
  readonly scope: ProjectViewRequest | null
  readonly narrowing: Narrowing
  readonly place: RefObject<GoalsPlace | null>
  readonly onOpenGoal: (from: DeliveryRow['openFrom']) => void
}

const ANSWER = {
  'not-shipped': { text: 'Not shipped', sign: SIGN.bad, tone: TONE_CLASS.bad },
  unknown: { text: 'Unknown', sign: SIGN.unsure, tone: TONE_CLASS.unsure },
  shipped: { text: 'Shipped', sign: SIGN.good, tone: TONE_CLASS.good },
} as const

const groupOf = ({ status, brokenHandoff }: DeliveryRow): GroupId => (status === 'unknown' ? `unknown-${brokenHandoff?.step ?? 'attempt'}` : status)

/** In the order they show. A missing review comes before a missing use: most work has no recorded use. */
const GROUPS: readonly { readonly id: GroupId; readonly status: DeliveryRow['status']; readonly text: string }[] = [
  { id: 'not-shipped', status: 'not-shipped', text: 'Not shipped' },
  { id: 'unknown-review', status: 'unknown', text: 'Unknown: no review answer' },
  { id: 'unknown-correction', status: 'unknown', text: 'Unknown: no correction shown' },
  { id: 'unknown-attempt', status: 'unknown', text: 'Unknown: a link is missing' },
  { id: 'unknown-use', status: 'unknown', text: 'Unknown: no confirmed use' },
  { id: 'shipped', status: 'shipped', text: 'Shipped' },
]

type Line =
  | { readonly kind: 'group'; readonly id: GroupId; readonly status: DeliveryRow['status']; readonly text: string; readonly count: number; readonly open: boolean }
  | { readonly kind: 'goal'; readonly goal: DeliveryRow }

const lineId = (line: Line): string => (line.kind === 'group' ? `group ${line.id}` : line.goal.id)
const heightOf = (line: Line): number => (line.kind === 'group' ? GROUP_HEIGHT : GOAL_HEIGHT)

const goalsText = (n: number): string => `${countText(n)} ${n === 1 ? 'goal' : 'goals'}`

function Group({ line }: { readonly line: Extract<Line, { kind: 'group' }> }) {
  const { sign, tone } = ANSWER[line.status]
  return (
    <span data-testid="goals-group" data-group={line.id} className="flex items-baseline gap-2 font-sans text-body font-medium text-rx-fg">
      <span aria-hidden="true" className="w-3 text-rx-dim">{line.count === 0 ? '' : line.open ? '▾' : '▸'}</span>
      <span aria-hidden="true" className={`w-3 text-center ${tone}`}>{sign}</span>
      {line.text}
      <span className="font-mono text-data font-normal text-rx-dim">{line.count === 0 ? 'none' : countText(line.count)}</span>
    </span>
  )
}

const LINE = 'block truncate'

/** What is missing, short enough for a 480px drawer. The page says the same at more length. */
function shortMissing({ step, state }: NonNullable<DeliveryRow['brokenHandoff']>): string {
  switch (step) {
    case 'correction':
      return 'no correction'
    case 'use':
      return state === 'broken' ? 'no fix after a failed use' : 'no confirmed use'
    case 'review':
      return 'no review answer'
    case 'attempt':
      return 'a link is missing'
  }
}

/** The next step's first clause, which fits a row. A reason can stand before the step. The page and the title have it all. */
export const shortNext = (next: string): string => next.replace(/\.$/, '').split('. ').at(-1)?.split(', ')[0] ?? next

function Goal({ goal }: { readonly goal: DeliveryRow }) {
  const { sign, tone, text } = ANSWER[goal.status]
  const asked = goal.asked.kind === 'unknown' ? 'What was asked is unknown' : goal.asked.text
  const missing = goal.brokenHandoff === null ? null : shortMissing(goal.brokenHandoff)
  return (
    <span className="block min-w-0">
      <span className={`${LINE} font-sans text-body font-medium text-rx-fg`} title={asked}>{asked}</span>
      <span className={LINE} title={`${goal.why}.`}>
        <span aria-hidden="true" className={tone}>{sign} </span>{text}{missing === null ? null : <span className="text-rx-dim"> · {missing}</span>}
      </span>
      <span className={`${LINE} text-rx-dim`} title={goal.next}>{goal.status === 'shipped' ? shortNext(goal.next) : `Next: ${shortNext(goal.next)}`}</span>
    </span>
  )
}

function Waited({ goal: { openWait, status } }: { readonly goal: DeliveryRow }) {
  if (status === 'shipped') return <span className="text-rx-dim" title="It shipped, so nothing is waiting">—</span>
  return openWait.kind === 'unmeasured' ? <span className="text-rx-dim" title={openWait.why}>—</span> : durationText(openWait.value)
}

function Usage({ goal: { costEstimate, tokens } }: { readonly goal: DeliveryRow }) {
  return (
    <span className="block">
      <span className={LINE} title={costEstimate.kind === 'priced' ? undefined : `${costText(costEstimate).note ?? ''}: ${costEstimate.why}`}>{costText(costEstimate).lead}</span>
      {tokens.kind === 'unmeasured'
        ? <span className={`${LINE} text-rx-dim`} title={tokens.why}>unmeasured</span>
        : <span className={`${LINE} text-rx-dim`} title={tokens.kind === 'partial' ? tokens.why : tokensExact(tokens.value)}>{tokensShort(tokens.value)}{tokens.kind === 'partial' ? '+' : ''} tok</span>}
    </span>
  )
}

const cell = (render: (goal: DeliveryRow) => ReactNode) => (line: Line): ReactNode => (line.kind === 'goal' ? render(line.goal) : null)

const COLUMNS: readonly TableColumn<Line>[] = [
  { id: 'asked', header: 'ASKED', renderCell: cell((goal) => <Goal goal={goal} />) },
  { id: 'waited', header: 'WAITING ↓', align: 'right', width: '76px', renderCell: cell((goal) => <Waited goal={goal} />) },
  { id: 'attempts', header: 'TRIES', align: 'right', width: '48px', renderCell: cell((goal) => countText(goal.attempts)) },
  { id: 'usage', header: 'EST. $', align: 'right', width: 'clamp(98px, 16cqw, 130px)', renderCell: cell((goal) => <Usage goal={goal} />) },
]
const NO_LINES: readonly Line[] = []

/** The first group that holds a goal: Not shipped when there is one. */
const firstOpen = (rows: readonly DeliveryRow[]): readonly GroupId[] =>
  GROUPS.filter(({ id }) => rows.some((row) => groupOf(row) === id)).slice(0, 1).map(({ id }) => id)

function linesOf(rows: readonly DeliveryRow[], open: readonly GroupId[]): readonly Line[] {
  return GROUPS.flatMap((group): Line[] => {
    const goals = rows.filter((row) => groupOf(row) === group.id)
    // "Not shipped" shows with none too: that nothing was refused is an answer.
    if (goals.length === 0 && group.id !== 'not-shipped') return []
    const isOpen = goals.length > 0 && open.includes(group.id)
    return [{ kind: 'group', ...group, count: goals.length, open: isOpen }, ...(isOpen ? goals.map((goal): Line => ({ kind: 'goal', goal })) : [])]
  })
}

/** The row of the goal that was opened. A push or a link gives a goal more names, so one shared name is enough. */
export function sameGoalId(rows: readonly Pick<DeliveryRow, 'id'>[], id: string | null): string | null {
  if (id === null || rows.some((row) => row.id === id)) return id
  const names = id.split(' ')
  // A later log can spell a commit in full. An address must match whole: pull/1 also starts pull/12.
  const isSame = (a: string, b: string): boolean => a === b || (commitId(a) !== null && commitId(b) !== null && sameCommit(a, b))
  return rows.find((row) => row.id.split(' ').some((name) => names.some((n) => isSame(n, name))))?.id ?? null
}

/** Why the list has no goal, in one sentence. */
export function emptyText({ hasHandoffs, runsInScope }: Pick<DeliveryList, 'hasHandoffs' | 'runsInScope'>, narrowing: Narrowing, range: ProjectViewRequest['range'] | undefined): string {
  if (!hasHandoffs) return 'No log of this project shows a pull request or a commit, so there is no work to follow here.'
  const filtered = narrowing.filters.length > 0 || narrowing.hiddenSourceLabels.length > 0
  if (runsInScope === 0 && filtered) return NO_RUNS_TEXT
  return `No run ${filtered ? 'that passes the filters' : 'in this time range'} worked on a pull request or a commit.${range === 'all' ? '' : ' Older work may show under All.'}`
}

function LoadedGoals({ list, scope, narrowing, place, onOpenGoal }: Omit<GoalsTabProps, 'client' | 'scope'> & { readonly list: DeliveryList; readonly scope: ProjectViewRequest }) {
  const [start] = useState((): GoalsPlace => {
    const left = place.current
    const isSame = left?.projectId === scope.projectId && left.range === scope.range && left.narrowing === narrowing
    // The groups it opens by itself are settled once: a refresh must not close the one being read.
    return isSame ? left : { projectId: scope.projectId, range: scope.range, narrowing, open: firstOpen(list.rows), scrollTop: 0, goalId: null }
  })
  const [open, setOpen] = useState(start.open)
  const now = useRef(start)
  const keep = (change: Partial<GoalsPlace>): void => {
    now.current = { ...now.current, ...change }
    place.current = now.current
  }
  const lines = useMemo(() => linesOf(list.rows, open), [list, open])
  const leftId = useMemo(() => sameGoalId(list.rows, start.goalId), [list, start])

  return (
    <Table
      columns={COLUMNS}
      focusKey="goals"
      rows={lines}
      getRowId={lineId}
      selectedRowId={leftId}
      virtualize
      fixedRows
      rowHeightOf={heightOf}
      renderSpan={(line) => (line.kind === 'group' ? <Group line={line} /> : null)}
      rowExpanded={(line) => (line.kind === 'group' && line.count > 0 ? line.open : undefined)}
      initialScrollTop={start.scrollTop}
      emptyMessage=""
      onScroll={(scrollTop) => {
        keep({ scrollTop })
      }}
      onRowClick={(line) => {
        if (line.kind === 'goal') {
          keep({ goalId: line.goal.id })
          onOpenGoal(line.goal.openFrom)
        } else if (line.count > 0) {
          const next = line.open ? open.filter((id) => id !== line.id) : [...open, line.id]
          setOpen(next)
          keep({ open: next })
        }
      }}
    />
  )
}

interface Held {
  readonly scope: ProjectViewRequest
  readonly list: DeliveryList | null
  readonly error: string | null
}

/** The list for `scope`. The Project view makes a new scope each time the index changes. */
function useGoals(client: ReaderClient | null, scope: ProjectViewRequest | null): Held | null {
  const [held, setHeld] = useState<Held | null>(null)
  useEffect(() => {
    if (client === null || scope === null) return
    const controller = new AbortController()
    void client.getDeliveryList({ ...scope, saved: loadSaved() }, { signal: controller.signal }).then((reply) => {
      if (controller.signal.aborted) return
      setHeld(reply.ok ? { scope, list: reply.value, error: null } : { scope, list: null, error: `Could not list this project's work (${reply.error.kind}).` })
    })
    return () => {
      controller.abort()
    }
  }, [client, scope])
  return held
}

const isSameScope = (a: ProjectViewRequest, b: ProjectViewRequest): boolean =>
  a.projectId === b.projectId && a.range === b.range && a.filters === b.filters && a.hiddenSourceLabels === b.hiddenSourceLabels

function countsText({ rows }: DeliveryList): string {
  const of = (status: DeliveryRow['status']): string => countText(rows.filter((row) => row.status === status).length)
  return `${goalsText(rows.length)}: ${of('not-shipped')} not shipped, ${of('unknown')} unknown, ${of('shipped')} shipped`
}

export function GoalsTab({ client, scope, ...rest }: GoalsTabProps) {
  const held = useGoals(client, scope)
  // A list of the same range and filters stays on screen while a newer one loads.
  const current = held !== null && scope !== null && isSameScope(held.scope, scope) ? held : null
  const list = current?.list ?? null
  useEffect(() => {
    if (list === null) return
    performance.clearMarks('runs:goals-page')
    performance.mark('runs:goals-page', { detail: { goals: list.rows.length, notShipped: list.rows.filter((row) => row.status === 'not-shipped').length } })
  }, [list])

  if (current?.error != null) return <p role="alert" className="pt-4 text-body text-bad">{current.error}</p>
  const isEmpty = list !== null && list.rows.length === 0
  return (
    <div data-testid="goals-tab" data-state={list === null ? 'loading' : isEmpty ? 'empty' : 'list'} className="flex flex-1 flex-col pt-4">
      <p role="status" data-testid="goals-counts" className="font-mono text-data text-rx-fg">{list === null ? 'Loading…' : isEmpty ? emptyText(list, rest.narrowing, scope?.range) : countsText(list)}</p>
      {isEmpty ? null : (
        <>
          <p data-testid="goals-range-note" className="mt-1 mb-3 text-data text-rx-dim">
            A goal is listed if any of its runs is in this range and passes the filters. Its answer, tries and cost count all its runs, those outside too.
          </p>
          <section aria-label="Work by outcome" className="@container -mx-4 min-h-[180px] flex-1 basis-0 border-t border-rx-border">
            <div className="h-full [&_td]:px-[5px] [&_th]:px-[5px] @min-[690px]:[&_td]:px-[10px] @min-[690px]:[&_th]:px-[10px]">{list === null || scope === null
              ? <Table columns={COLUMNS} rows={NO_LINES} getRowId={lineId} loading emptyMessage="" />
              : <LoadedGoals key={scope.range} list={list} scope={scope} {...rest} />}</div>
          </section>
        </>
      )}
    </div>
  )
}
