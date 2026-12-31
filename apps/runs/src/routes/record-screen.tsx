// The Record screen's frame: the header, the river band, the stats
// strip and the lower split. The river fills its band (../river/river.tsx); the step table and
// detail fill their slots later, and until then each slot keeps its size.
//
// One `getRecordView` per run. While it is out, the header shows its skeleton and every figure
// reads `—` (Loading). A run whose file Claude Code pruned comes back
// as `log-file-missing` with its index row: the header and the strip draw from that row, and the
// river band says the file is gone. An unknown run asks again
// when the index changes, since the launch scan may not have reached it yet.
//
// Each settled state is a `runs:record-page` mark holding the reply as it came: the view's raw
// `run` and `statsStrip`, or the raw index row of a missing file. It never holds what
// `figuresOfView` or `figuresOfRow` made of them, so `app-check record` writes its own expected
// text from the reply, and a wrong field in either function shows on the page as a difference.

import { duration, instant, runId as runIdOf } from 'agent-logs'
import type { RunId, ToolCategory } from 'agent-logs'
import { useEffect, useRef, useState } from 'react'

import { RecordHeader, UNTITLED } from '@/components/RecordHeader'
import type { RecordHeaderProps } from '@/components/RecordHeader'
import { StatStrip } from '@/components/StatStrip'
import type { StatCellProps } from '@/components/StatCell'
import { countText, durationText, waitsText } from '@/lib/time-format'
import { costText, tokensExact, tokensShort, tokensText } from '@/lib/usage-format'

import type { ApiError, IndexRow, ReaderClient, RecordView } from '../reader/api'
import { playbackModeFor } from '../reader/record-view'
import { momentOf, RecordController } from '../record/controller'
import { RecordCostPanel } from '../record/cost-panel'
import { selectFailure, useFailureKeys } from '../record/failures'
import { PlaybackControls } from '../record/playback-controls'
import { StepDetail } from '../record/step-detail'
import { StepTable } from '../record/step-table'
import { River } from '../river/river'
import { ShareDialog } from '../share/share-dialog'
import type { ShareHost } from '../share/share-host'
import { nativeShareHost } from '../share/share-host'
import type { RecordNames } from './index'

export type RecordState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'view'; readonly view: RecordView }
  | { readonly kind: 'missing'; readonly row: IndexRow }
  | { readonly kind: 'error'; readonly error: ApiError }

/** The river band's words for a pruned file: the error's own. */
export const MISSING_TEXT = 'Log file missing. The header and stats come from the scan index.'

/** The four tool cells of a short run, in order. */
const TOOL_CELLS: readonly ToolCategory[] = ['Read', 'Command', 'Edit', 'Web']

/** What the header and strip draw: a `RecordView`, or the index row of a run whose file is gone. */
export interface RecordFigures {
  readonly header: Omit<RecordHeaderProps, 'loading'>
  readonly toolCounts: Readonly<Record<ToolCategory, number>>
  /** Null when the file is gone: the index keeps no tokens per tool. */
  readonly toolTokens: Readonly<Record<ToolCategory, number>> | null
  readonly waitCount: number
  readonly totalWaitDuration: number
  readonly playbackMode: 'short' | 'long'
  readonly projectName: string
  readonly projectId: string
}

export function figuresOfView(view: RecordView): RecordFigures {
  const { run, statsStrip: s } = view
  return {
    header: {
      title: run.title,
      primaryModel: run.primaryModel,
      runner: run.runner,
      sourceLabel: run.sourceLabel,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      wallDuration: run.wallDuration,
      activeDuration: s.activeDuration,
      stepCount: s.stepCount,
      subAgentCount: s.subAgentCount,
      turnCount: s.turnCount,
      tokensTotal: s.tokensTotal,
      costEstimate: s.costEstimate,
    },
    toolCounts: s.toolCounts,
    toolTokens: s.toolTokens,
    waitCount: s.waitCount,
    totalWaitDuration: Number(s.totalWaitDuration),
    playbackMode: view.playbackMode,
    projectName: view.project.name,
    projectId: view.project.id,
  }
}

export function figuresOfRow(row: IndexRow): RecordFigures {
  return {
    header: {
      title: row.title,
      primaryModel: row.primaryModel,
      runner: row.runner,
      sourceLabel: row.sourceLabel,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      wallDuration: row.wallDuration,
      activeDuration: row.activeDuration,
      stepCount: row.stepCount,
      subAgentCount: row.subAgentCount,
      turnCount: row.turnCount,
      tokensTotal: row.tokensTotal,
      costEstimate: row.costEstimate,
    },
    toolCounts: row.toolCounts,
    toolTokens: null,
    waitCount: row.waitCount,
    totalWaitDuration: Number(row.totalWaitDuration),
    playbackMode: playbackModeFor(Number(row.wallDuration), row.stepCount),
    projectName: row.projectName,
    projectId: row.projectId,
  }
}

/**
 * The strip's cells (`spaced`): est. $ first, steps, then the four
 * tool counts on a short run or active time and tokens on a long one, then sub-agents, turns and
 * waits. Turns always shows; a narrow window scrolls the strip.
 */
export function stripItems(f: RecordFigures): StatCellProps[] {
  const h = f.header
  const cost = costText(h.costEstimate)
  const est: StatCellProps = {
    label: 'Est. $',
    value: cost.value,
    status: cost.kind === 'priced' ? 'ok' : 'unmeasured',
    secondary: `price table ${h.costEstimate.priceTableVersion}`,
    emphasize: true,
    ...(cost.note === null ? {} : { unavailableReason: cost.note }),
    ...(h.costEstimate.kind === 'unpriced' && cost.kind === 'none' ? { inlineNote: 'unpriced' } : {}),
  }
  const middle: StatCellProps[] =
    f.playbackMode === 'short'
      ? TOOL_CELLS.map((c) => ({
          label: c,
          value: countText(f.toolCounts[c]),
          ...(f.toolTokens === null ? { unavailableReason: 'tokens per tool need the log file' } : { secondary: tokensText(f.toolTokens[c]) }),
        }))
      : [
          { label: 'Active', value: durationText(h.activeDuration) },
          { label: 'Tokens', value: tokensShort(h.tokensTotal), secondary: tokensExact(h.tokensTotal) },
        ]
  return [
    est,
    { label: 'Steps', value: countText(h.stepCount) },
    ...middle,
    { label: 'Sub-agents', value: countText(h.subAgentCount) },
    { label: 'Turns', value: countText(h.turnCount) },
    { label: 'Waits', value: waitsText(f.waitCount, f.totalWaitDuration) },
  ]
}

/** The strip's last cells: failures and limit stops, where the run has some or its log cannot say. */
export function troubleItems(view: Pick<RecordView, 'failures' | 'limitStops' | 'run'>, onFirst: () => void): StatCellProps[] {
  const { failures, limitStops, run } = view
  const failed = failures.steps.length
  const items: StatCellProps[] = []
  const noResult = failures.withoutResult === 0 ? null : `${countText(failures.withoutResult)} ${failures.withoutResult === 1 ? 'step has' : 'steps have'} no result in the log`
  if (failed > 0) {
    const kinds = Object.entries(failures.byCategory).flatMap(([c, n]) => (n === 0 ? [] : [`${countText(n)} ${c === 'Agent' ? 'Sub-agent' : c}`]))
    items.push({ label: 'Failed', value: `${countText(failed)} failed`, secondary: [...kinds, ...(noResult === null ? [] : [noResult])].join(' · '), onPress: onFirst })
  } else if (run.stepCount > 0 && failures.withoutResult === run.stepCount) {
    items.push({ label: 'Failed', value: '—', status: 'unavailable', unavailableReason: 'no step has a result in the log' })
  }
  if (limitStops.stops.length > 0) {
    items.push({ label: 'Limit stops', value: countText(limitStops.stops.length), ...(limitStops.unknown === null ? {} : { unavailableReason: `there may be more: ${limitStops.unknown}` }) })
  } else if (limitStops.unknown !== null) {
    items.push({ label: 'Limit stops', value: '—', status: 'unavailable', unavailableReason: limitStops.unknown })
  }
  return items
}

/** Header props while Loading: never seen, since `loading` blanks every figure. */
const LOADING_HEADER: Omit<RecordHeaderProps, 'loading'> = {
  title: '',
  primaryModel: '',
  runner: 'claude_code',
  sourceLabel: '',
  startedAt: instant(0),
  endedAt: instant(0),
  wallDuration: duration(0),
  activeDuration: duration(0),
  stepCount: 0,
  subAgentCount: 0,
  turnCount: 0,
  tokensTotal: 0,
  costEstimate: { kind: 'unmeasured', priceTableVersion: '', why: 'loading' },
}

/** The strip's cells while Loading: a short run's, each `—`. */
const LOADING_ITEMS: readonly StatCellProps[] = ['Est. $', 'Steps', ...TOOL_CELLS, 'Sub-agents', 'Turns', 'Waits'].map((label) => ({ label, value: '—' }))

function idOf(text: string): RunId | null {
  try {
    return runIdOf(text)
  } catch {
    return null
  }
}

const LOADING: RecordState = { kind: 'loading' }

/**
 * `getRecordView` for one run. A newer run aborts the older ask; `not-found` asks again on
 * `index-changed`. Each answer is held with its run id, so the render that brings a new run id
 * reads Loading, never the last run's figures under the new id.
 */
export function useRecordView(client: ReaderClient | null, runId: string): RecordState {
  const [held, setHeld] = useState<{ readonly runId: string; readonly state: RecordState }>({ runId, state: LOADING })
  const [attempt, setAttempt] = useState(0)
  const lastKind = useRef<string>('loading')

  useEffect(() => {
    const put = (state: RecordState): void => {
      lastKind.current = state.kind === 'error' ? state.error.kind : state.kind
      setHeld({ runId, state })
    }
    lastKind.current = 'loading'
    const id = idOf(runId)
    if (id === null) {
      put({ kind: 'error', error: { kind: 'invalid-request', field: 'runId', why: 'Expected a run id' } })
      return
    }
    if (client === null) {
      put({ kind: 'error', error: { kind: 'internal', why: 'The reader is not running' } })
      return
    }
    const controller = new AbortController()
    void client.getRecordView({ runId: id }, { signal: controller.signal }).then((reply) => {
      if (controller.signal.aborted) return
      put(
        reply.ok
          ? { kind: 'view', view: reply.value }
          : reply.error.kind === 'log-file-missing'
            ? { kind: 'missing', row: reply.error.row }
            : { kind: 'error', error: reply.error },
      )
    })
    return () => {
      controller.abort()
    }
  }, [client, runId, attempt])

  useEffect(() => {
    if (client === null) return
    return client.subscribe((event) => {
      if (event.kind === 'index-changed' && lastKind.current === 'not-found') {
        setAttempt((n) => n + 1)
      }
    })
  }, [client])

  return held.runId === runId ? held.state : LOADING
}

/** An object's own fields, less the named ones: here, those that hold paths. */
function without(o: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))
}

/**
 * The settled state as a mark: the reply as it came, or the error's kind. It leaves out the
 * fields that hold paths (`rootSession` with its log path and cwd, `filesTouched`,
 * `rootFilePath`), which the header and strip never show, and never passes through
 * `figuresOfView` or `figuresOfRow`.
 */
function markOf(runId: string, state: RecordState): Record<string, unknown> | null {
  switch (state.kind) {
    case 'loading':
      return null
    case 'error':
      return { runId, state: 'error', errorKind: state.error.kind }
    case 'view':
      return {
        runId,
        state: 'view',
        playbackMode: state.view.playbackMode,
        projectName: state.view.project.name,
        run: without(state.view.run, ['rootSession', 'filesTouched']),
        statsStrip: state.view.statsStrip,
        failedSteps: state.view.failures.steps.length,
        limitStops: state.view.limitStops,
      }
    case 'missing':
      return { runId, state: 'missing', row: without(state.row, ['rootFilePath']) }
  }
}

function errorText(error: ApiError): string {
  switch (error.kind) {
    case 'not-found':
      return 'Run not found. It may not be indexed yet; the page asks again when the index changes.'
    case 'cancelled':
      return 'Cancelled.'
    case 'invalid-request':
      return `Not a run id (${error.field}).`
    case 'internal':
    case 'storage-failed':
      return `Could not open this run: ${error.why}`
    default:
      return `Could not open this run (${error.kind}).`
  }
}

export interface RecordScreenProps {
  readonly client: ReaderClient | null
  readonly runId: string
  /** The breadcrumb's project and title, once the call names them; null while it has not. */
  readonly onCrumbs: (crumbs: RecordNames | null) => void
  /** Opens whether the work this run belongs to shipped. */
  readonly onDelivery?: () => void
  /** Opens the Sharing panel, where the server's address is set. */
  readonly onSharing?: () => void
  /** Sends a shared run. Tests pass their own; the app uses Rust. */
  readonly shareHost?: ShareHost
}

const PANEL = 'min-h-0 min-w-0 rounded-md border border-rx-border'

export function RecordScreen({ client, runId, onCrumbs, onDelivery, onSharing, shareHost = nativeShareHost }: RecordScreenProps) {
  const state = useRecordView(client, runId)
  // The one selection, playhead and view that the river and its controls share.
  const [controller] = useState(() => new RecordController())
  const view = state.kind === 'view' ? state.view : null
  // The run whose Share dialog is open: another run never opens under it.
  const costToggle = useRef<HTMLButtonElement>(null)
  const [costRun, setCostRun] = useState<string | null>(null)
  const [sharing, setSharing] = useState<string | null>(null)
  const figures = state.kind === 'view' ? figuresOfView(state.view) : state.kind === 'missing' ? figuresOfRow(state.row) : null

  useFailureKeys(controller, view)
  const trouble =
    view === null
      ? []
      : troubleItems(view, () => {
          selectFailure(controller, view.failures.steps[0], view.run.rootSession.id)
        })

  const crumbProject = figures?.projectName ?? null
  const crumbProjectId = figures?.projectId ?? null
  const crumbTitle = figures?.header.title ?? null
  useEffect(() => {
    onCrumbs(crumbProject === null || crumbProjectId === null || crumbTitle === null ? null : { runId, project: crumbProject, projectId: crumbProjectId, title: crumbTitle.trim() === '' ? UNTITLED : crumbTitle })
  }, [onCrumbs, runId, crumbProject, crumbProjectId, crumbTitle])

  // After the DOM shows the state, so a check that sees the mark can read the page.
  useEffect(() => {
    const detail = markOf(runId, state)
    if (detail !== null) performance.mark('runs:record-page', { detail })
  }, [runId, state])

  const loading = state.kind === 'loading'
  return (
    <div
      className="grid h-full min-h-[660px] grid-rows-[auto_minmax(300px,1.15fr)_auto_minmax(220px,1fr)] bg-rx-bar"
      data-testid="screen-record"
      data-state={state.kind}
      data-mode={figures?.playbackMode ?? ''}
    >
      {state.kind === 'error' ? (
        <header className="px-[18px] pt-[12px] pb-[6px]" data-testid="record-header">
          <h1 className="font-sans text-h1 text-rx-fg">Run</h1>
          <div className="mt-[4px] font-mono text-data text-bad" role="alert" data-testid="record-error">
            {errorText(state.error)}
          </div>
        </header>
      ) : (
        <RecordHeader {...(figures?.header ?? LOADING_HEADER)} loading={loading} {...(onDelivery === undefined ? {} : { onDelivery })} {...(view === null || onSharing === undefined ? {} : { onShare: () => { setSharing(runId) } })} />
      )}

      {/* The river band: the river and its playback controls. */}
      <section aria-label="River" data-testid="record-river-slot" className={`relative mx-[10px] my-[6px] overflow-hidden bg-rx-field ${PANEL}`}>
        {state.kind === 'missing' ? (
          <div className="absolute inset-0 flex items-center justify-center p-[var(--rx-space-lg)]">
            <p className="font-mono text-data text-bad" role="status" data-testid="record-missing">
              {MISSING_TEXT}
            </p>
          </div>
        ) : (
          <div className="absolute inset-0">
            <River
              client={client}
              view={view}
              runId={runId}
              error={state.kind === 'error' ? errorText(state.error) : null}
              controller={controller}
              legend={view?.playbackMode !== 'long'}
              footer={(data) =>
                view === null ? null : (
                  <PlaybackControls
                    controller={controller}
                    mode={view.playbackMode}
                    startedAt={view.run.startedAt}
                    wallDuration={view.run.wallDuration}
                    stepCount={view.run.stepCount}
                    turns={view.turns}
                    data={data}
                    grouping={view.subAgentGroups.length > 0}
                  />
                )
              }
            />
          </div>
        )}
      </section>

      <div className="mx-[10px]">
        <StatStrip layout="spaced" items={figures !== null ? [...stripItems(figures), ...trouble] : state.kind === 'error' ? [] : LOADING_ITEMS} loading={loading} />
      </div>

      {/* The lower split: the step table and the step detail. */}
      <div className="mx-[10px] mt-[8px] mb-[10px] grid min-h-0 grid-cols-[1.3fr_1fr] gap-[10px]" data-testid="record-lower-slot">
        <section aria-label="Steps" data-testid="record-steps-slot" className={`${PANEL} min-h-0 overflow-hidden`}>
          {view === null ? null : <StepTable client={client} view={view} controller={controller} />}
        </section>
        <div data-testid="record-detail-slot" className={`${PANEL} flex min-h-0 flex-col overflow-hidden`}>
          {view?.costs === undefined ? null : (
            <button
              type="button"
              ref={costToggle}
              aria-expanded={costRun === runId}
              className="self-start px-3 py-1 font-mono text-data text-rx-dim hover:text-rx-fg"
              onClick={() => { setCostRun(costRun === runId ? null : runId) }}
            >{costRun === runId ? 'Close cost breakdown' : 'Cost breakdown'}</button>
          )}
          <div className="min-h-0 flex-1">
            {view === null ? null : costRun === runId && view.costs !== undefined ? (
              <RecordCostPanel view={view} costs={view.costs} onSelect={(step) => {
                controller.select(momentOf({ ...step, agent: step.sessionId === view.run.rootSession.id ? null : step.sessionId }), 'costs')
                setCostRun(null)
                costToggle.current?.focus()
              }} />
            ) : <StepDetail client={client} view={view} controller={controller} />}
          </div>
        </div>
      </div>
      {sharing === runId && view !== null && client !== null && onSharing !== undefined ? (
        <ShareDialog client={client} host={shareHost} view={view} onClose={() => { setSharing(null) }} onOpenSources={onSharing} />
      ) : null}
    </div>
  )
}
