// `River`: the record page's top band. The main stream of one run on the squeezed time axis,
// its sub-agents on their own lanes, its waits as dashed gaps, its idle stretches as breaks, and
// the tool legend top right.
//
// It mounts a RiverScene from an effect and hands it each new set of steps; the scene keeps
// hover outside React, and the view span, selection and playhead on the page's controller. What the river drew goes straight to
// `data-state` on its box as JSON counts, not through React state.
//
// States: Loading (`Loading run timeline…`, with the bytes read for a large run) until the reply
// and the main stream's steps are in;
// Empty, a run with no tool call on its main stream, keeps the straight baseline under `No tool calls recorded in
// this run`; Error is a red strip along the top, over whatever steps were read.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { ColorLegend } from '@/components/primitives/color-legend'
import type { ColorLegendItem } from '@/components/primitives/color-legend'

import type { ReaderClient, RecordView } from '../reader/api'
import { RecordController } from '../record/controller'
import { grouping, useRiverSteps } from './river-data'
import { RiverScene, readRiverPalette } from './river-scene'
import type { RiverState } from './river-scene'
import type { RiverData } from './model'
import { useStepTooltip } from './step-tooltip'

export const RIVER_LOADING_TEXT = 'Loading run timeline…'
export const RIVER_EMPTY_TEXT = 'No tool calls recorded in this run'
/** A grouped run waits this long for the lanes in view to settle before asking for their steps. */
const LANES_SETTLE_MS = 150

/** The record page's tool legend. */
export const RIVER_LEGEND: readonly ColorLegendItem[] = [
  { id: 'Read', label: 'Read', color: 'var(--rx-tool-read)' },
  { id: 'Command', label: 'Command', color: 'var(--rx-tool-command)' },
  { id: 'Edit', label: 'Edit', color: 'var(--rx-tool-edit)' },
  { id: 'Web', label: 'Web', color: 'var(--rx-tool-web)' },
  { id: 'Agent', label: 'Sub-agent start', color: 'var(--rx-tool-agent)' },
  { id: 'Other', label: 'Other', color: 'var(--rx-tool-other)' },
  { id: 'Wait', label: 'Wait', color: 'var(--rx-wait)', swatch: 'dash' },
]

/** The legend for what this run's river draws: failures and limit stops only where it has some. */
export function riverLegend(data: Pick<RiverData, 'failures' | 'limitStops'> | null): readonly ColorLegendItem[] {
  return [
    ...RIVER_LEGEND,
    ...((data?.failures?.length ?? 0) === 0 ? [] : [{ id: 'Failed', label: 'Failed', color: 'var(--rx-bad)', swatch: 'cross' } as const]),
    ...((data?.limitStops?.length ?? 0) === 0 ? [] : [{ id: 'LimitStop', label: 'Limit stop', color: 'var(--rx-fg)', swatch: 'upright' } as const]),
  ]
}

export interface RiverProps {
  readonly client: ReaderClient | null
  /** The run's `getRecordView` reply; null while it is out or when it failed. */
  readonly view: RecordView | null
  /** The run being opened, so the loading line can say how much of it is read. */
  readonly runId?: string
  /** Set when `getRecordView` failed: the strip's words. */
  readonly error?: string | null
  /** The page's selection, playhead and view; the river keeps its own when none is given. */
  readonly controller?: RecordController
  /** Drawn below the canvas with the river's own data: the playback controls. */
  readonly footer?: (data: RiverData | null) => ReactNode
  /** A long run puts the legend with its controls, not over the canvas. */
  readonly legend?: boolean
}

const megabytes = (bytes: number): string => (bytes / 1e6).toFixed(1)

/** `41.2 of 96.0 MB read`, from the reader's `record-progress` for this run; null until one comes. */
function useReadSoFar(client: ReaderClient | null, runId: string | undefined): string | null {
  const [held, setHeld] = useState<{ readonly runId: string; readonly text: string } | null>(null)
  useEffect(() => {
    if (client === null || runId === undefined) return
    return client.subscribe((event) => {
      if (event.kind === 'record-progress' && event.runId === runId) setHeld({ runId, text: `${megabytes(event.bytesDone)} of ${megabytes(event.bytesTotal)} MB read` })
    })
  }, [client, runId])
  return held !== null && held.runId === runId ? held.text : null
}

function writeState(el: HTMLElement | null, state: RiverState): void {
  if (el === null) return
  el.dataset['state'] = JSON.stringify(state)
}

export function River({ client, view, runId, error = null, controller, footer, legend = true }: RiverProps) {
  const readSoFar = useReadSoFar(client, runId)
  const [own] = useState(() => new RecordController())
  const shared = controller ?? own
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<RiverScene | null>(null)
  const { onHoverStep, tooltip } = useStepTooltip()
  const hoverRef = useRef(onHoverStep)
  useEffect(() => {
    hoverRef.current = onHoverStep
  }, [onHoverStep])

  // A grouped run wants the lanes it draws, once they stop changing; any other run wants all.
  const [drawn, setDrawn] = useState<{ readonly runId: string; readonly ids: readonly string[] } | null>(null)
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view
  const onLanes = useCallback((ids: readonly string[]) => {
    if (settle.current !== null) clearTimeout(settle.current)
    settle.current = setTimeout(() => {
      const runId = viewRef.current?.run.id
      if (runId !== undefined) setDrawn({ runId, ids })
    }, LANES_SETTLE_MS)
  }, [])
  const wanted = useMemo(() => {
    if (view === null) return []
    const all = view.subAgents.map((a) => a.id)
    if (!grouping(view)) return all
    const ids = new Set<string>(drawn?.runId === view.run.id ? drawn.ids : [])
    return all.filter((id) => ids.has(id))
  }, [view, drawn])
  const load = useRiverSteps(client, view, wanted)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    let scene: RiverScene
    try {
      scene = new RiverScene(canvas, {
        palette: readRiverPalette(document.documentElement),
        controller: shared,
        onHoverStep: (step, anchor) => {
          hoverRef.current(step, anchor)
        },
        onState: (state) => {
          writeState(boxRef.current, state)
        },
        onLanes,
      })
    } catch {
      // A webview with no Canvas 2D context draws no river; the states above still show.
      return
    }
    sceneRef.current = scene
    return () => {
      sceneRef.current = null
      scene.destroy()
      shared.pause()
      if (settle.current !== null) clearTimeout(settle.current)
    }
  }, [shared, onLanes])

  const complete = load.status === 'ready'
  useEffect(() => {
    const scene = sceneRef.current
    if (scene === null) return
    if (view === null || load.data === null) {
      scene.setData(null, null)
      return
    }
    const subAgentSteps = view.subAgents.reduce((n, s) => n + s.stepCount, 0)
    scene.setData(load.data, {
      runId: view.run.id,
      complete,
      // The reply's own counts, raw, for the check to hold the drawing against.
      expected: { stepCount: view.run.stepCount, subAgentSteps, waitCount: view.run.waitCount, replyWaits: view.waits.length, replyIdleGaps: view.idleGaps.length, playbackMode: view.playbackMode },
    })
  }, [view, load.data, complete])

  const loading = error === null && (view === null || load.status === 'idle')
  // Empty when there is no step to draw, on the stream or on a lane.
  const empty = !loading && view !== null && load.status === 'ready' && load.steps.length === 0
  const strip = error ?? load.error
  const status = strip !== null ? 'error' : loading ? 'loading' : empty ? 'empty' : load.status

  return (
    <div className="flex h-full w-full flex-col">
      <div ref={boxRef} className="relative min-h-0 w-full flex-1 overflow-hidden" data-testid="river" data-status={status}>
      <canvas ref={canvasRef} className="block h-full w-full touch-none outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus" role="application" aria-label="Run timeline" tabIndex={0} data-testid="river-canvas" />
      {legend ? <ColorLegend items={riverLegend(load.data)} ariaLabel="River legend" className="pointer-events-none absolute top-[8px] right-[14px] justify-end" /> : null}
      {strip !== null ? (
        // The run's own failure is the header's alert; a page the river could not read is the river's.
        <div role={error === null ? 'alert' : undefined} data-testid="river-error" className="absolute inset-x-0 top-0 border-b border-bad bg-[rgba(248,113,113,0.12)] px-[var(--rx-space-md)] py-[3px] font-mono text-data text-bad">
          {strip}
        </div>
      ) : null}
      {loading ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <p role="status" data-testid="river-loading" className="font-mono text-data text-rx-dim">
            {readSoFar === null ? RIVER_LOADING_TEXT : `${RIVER_LOADING_TEXT} ${readSoFar}`}
          </p>
        </div>
      ) : null}
      {empty ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <p role="status" data-testid="river-empty" className="-translate-y-[22px] font-mono text-data text-rx-dim">
            {RIVER_EMPTY_TEXT}
          </p>
        </div>
      ) : null}
      {tooltip}
      </div>
      {footer?.(load.data)}
    </div>
  )
}
