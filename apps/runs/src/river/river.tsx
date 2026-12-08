// `River`: the record page's top band. The main stream of one run on the squeezed time axis,
// its sub-agents on their own lanes, its waits as dashed gaps, its idle stretches as breaks, and
// the tool legend top right.
//
// It mounts a RiverScene from an effect and hands it each new set of steps; the scene keeps the
// view span, hover and selection outside React. What the river drew goes straight to
// `data-state` on its box as JSON counts, not through React state.
//
// States: Loading (`Loading run timeline…`) until the reply and the main stream's steps are in;
// Empty, a run with no tool call on its main stream, keeps the straight baseline under `No tool calls recorded in
// this run`; Error is a red strip along the top, over whatever steps were read.

import { useEffect, useMemo, useRef } from 'react'

import { ColorLegend } from '@/components/primitives/color-legend'
import type { ColorLegendItem } from '@/components/primitives/color-legend'

import type { ReaderClient, RecordView } from '../reader/api'
import { useRiverSteps } from './river-data'
import { RiverScene, readRiverPalette } from './river-scene'
import type { RiverState } from './river-scene'
import type { RiverStep } from './model'
import { useStepTooltip } from './step-tooltip'

export const RIVER_LOADING_TEXT = 'Loading run timeline…'
export const RIVER_EMPTY_TEXT = 'No tool calls recorded in this run'

/** The record page's tool legend. */
export const RIVER_LEGEND: readonly ColorLegendItem[] = [
  { id: 'Read', label: 'Read', color: 'var(--rx-tool-read)' },
  { id: 'Command', label: 'Command', color: 'var(--rx-tool-command)' },
  { id: 'Edit', label: 'Edit', color: 'var(--rx-tool-edit)' },
  { id: 'Web', label: 'Web', color: 'var(--rx-tool-web)' },
  { id: 'Agent', label: 'Sub-agent start', color: 'var(--rx-tool-agent)' },
  { id: 'Wait', label: 'Wait', color: 'var(--rx-wait)', swatch: 'dash' },
]

export interface RiverProps {
  readonly client: ReaderClient | null
  /** The run's `getRecordView` reply; null while it is out or when it failed. */
  readonly view: RecordView | null
  /** Set when `getRecordView` failed: the strip's words. */
  readonly error?: string | null
  readonly onSelectStep?: (step: RiverStep) => void
}

function writeState(el: HTMLElement | null, state: RiverState): void {
  if (el === null) return
  el.dataset['state'] = JSON.stringify(state)
}

export function River({ client, view, error = null, onSelectStep }: RiverProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<RiverScene | null>(null)
  const selectRef = useRef(onSelectStep)
  const { onHoverStep, tooltip } = useStepTooltip()
  const hoverRef = useRef(onHoverStep)
  useEffect(() => {
    selectRef.current = onSelectStep
    hoverRef.current = onHoverStep
  }, [onSelectStep, onHoverStep])

  const wanted = useMemo(() => view?.subAgents.map((a) => a.id) ?? [], [view])
  const load = useRiverSteps(client, view, wanted)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    let scene: RiverScene
    try {
      scene = new RiverScene(canvas, {
        palette: readRiverPalette(document.documentElement),
        onHoverStep: (step, anchor) => {
          hoverRef.current(step, anchor)
        },
        onSelectStep: (step) => {
          selectRef.current?.(step)
        },
        onState: (state) => {
          writeState(boxRef.current, state)
        },
      })
    } catch {
      // A webview with no Canvas 2D context draws no river; the states above still show.
      return
    }
    sceneRef.current = scene
    return () => {
      sceneRef.current = null
      scene.destroy()
    }
  }, [])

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
    <div ref={boxRef} className="relative h-full w-full overflow-hidden" data-testid="river" data-status={status}>
      <canvas ref={canvasRef} className="block h-full w-full touch-none outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus" role="application" aria-label="Run timeline" tabIndex={0} data-testid="river-canvas" />
      <ColorLegend items={RIVER_LEGEND} ariaLabel="River legend" className="pointer-events-none absolute top-[8px] right-[14px] justify-end" />
      {strip !== null ? (
        // The run's own failure is the header's alert; a page the river could not read is the river's.
        <div role={error === null ? 'alert' : undefined} data-testid="river-error" className="absolute inset-x-0 top-0 border-b border-bad bg-[rgba(248,113,113,0.12)] px-[var(--rx-space-md)] py-[3px] font-mono text-data text-bad">
          {strip}
        </div>
      ) : null}
      {loading ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <p role="status" data-testid="river-loading" className="font-mono text-data text-rx-dim">
            {RIVER_LOADING_TEXT}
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
  )
}
