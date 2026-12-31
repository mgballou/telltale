// `PlaybackControls`: the bar under the river.
//
// A short run: play and pause, the speed (1×, 2×, 4×, 8×), a slider along the squeezed axis and
// `<elapsed> / <wall>`. A long run: a row with play, speed, the sub-agent chip and the tool
// legend; a `your turns` track with a tick per turn, which is its slider; and a map of the whole
// run with a brush that sets the river's view.
//
// The playhead and the brush move every frame while playing, so they are written to the DOM from
// the controller's changes; React renders only when play, speed or the axis changes.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react'

import { Button } from '@/components/primitives/button'
import { Chip } from '@/components/primitives/chip'
import { ColorLegend } from '@/components/primitives/color-legend'

import { CanvasSurface } from '../canvas'
import { tOf, uOf } from '../river/axis'
import { PLOT_INSET_PX } from '../river/model'
import type { RiverData } from '../river/model'
import { readRiverPalette } from '../river/river-scene'
import { riverLegend } from '../river/river'
import { clockText } from './clock'
import type { RecordController } from './controller'
import { drawMinimap } from './minimap'

export interface PlaybackControlsProps {
  readonly controller: RecordController
  readonly mode: 'short' | 'long'
  readonly startedAt: number
  readonly wallDuration: number
  readonly stepCount: number
  /** The person's prompts, for the long run's ticks; `previewText` is their own words. */
  readonly turns: readonly { readonly id: string; readonly startedAt: number; readonly previewText: string }[]
  /** The river's data, for the map; null while it loads. */
  readonly data: RiverData | null
  /** The long run groups its sub-agents by hour: a chip opens and folds them. */
  readonly grouping?: boolean
}

/** A press this close to the brush's edge, in px, resizes it; a brush narrower than twice that only moves. */
const EDGE_PX = 6
const MIN_VIEW = 0.002
/** The long run's tracks share the river's x range, so one place is the same on all of them. */
const ON_RIVER = { marginInline: PLOT_INSET_PX } as const
const TIP_CHARS = 200

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
const percent = (u: number): string => `${String(u * 100)}%`
const dayText = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })

function placeOf(el: Element, clientX: number): { u: number; width: number } {
  const rect = el.getBoundingClientRect()
  return { u: clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1), width: rect.width }
}

export const GROUPED_LABEL = 'sub-agents grouped by hour · click to expand'
export const EXPANDED_LABEL = 'sub-agents expanded · click to group by hour'

/** Shown while some hour is one mark, or every hour is open; zoomed in past the marks, neither. */
function GroupChip({ controller }: { readonly controller: RecordController }) {
  const subscribe = useCallback(
    (onChange: () => void) =>
      controller.subscribe((c) => {
        if (c.what === 'groups') onChange()
      }),
    [controller],
  )
  const label = useSyncExternalStore(subscribe, () => (controller.fold.all ? EXPANDED_LABEL : controller.grouped ? GROUPED_LABEL : null))
  return label === null ? null : (
    <Chip
      label={label}
      onClick={() => {
        controller.toggleAllHours()
      }}
    />
  )
}

function Minimap({ controller, data }: { readonly controller: RecordController; readonly data: RiverData | null }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const brushRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ edge: 'left' | 'right' | 'move'; offset: number } | null>(null)
  const dataRef = useRef(data)
  const surfaceRef = useRef<CanvasSurface | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const palette = readRiverPalette(document.documentElement)
    try {
      surfaceRef.current = new CanvasSurface(canvas, {
        onResize: () => undefined,
        onFrame: (ctx, _now, width, height) => {
          if (dataRef.current !== null && controller.axis !== null) drawMinimap(ctx, width, height, dataRef.current, controller.axis, palette)
          return false
        },
      })
    } catch {
      // No 2D context: the brush still works over an empty strip.
      return
    }
    return () => {
      surfaceRef.current?.destroy()
      surfaceRef.current = null
    }
  }, [controller])

  useLayoutEffect(() => {
    dataRef.current = data
    surfaceRef.current?.wake()
    const place = (): void => {
      const brush = brushRef.current
      if (brush === null) return
      brush.style.left = percent(controller.view.startU)
      brush.style.width = percent(controller.view.endU - controller.view.startU)
    }
    place()
    return controller.subscribe((change) => {
      if (change.what === 'view') place()
      if (change.what === 'axis') surfaceRef.current?.wake()
    })
  }, [controller, data])

  const down = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const { u, width } = placeOf(event.currentTarget, event.clientX)
    const { startU, endU } = controller.view
    const span = endU - startU
    const resizable = span * width >= EDGE_PX * 2
    if (resizable && Math.abs(u - startU) * width <= EDGE_PX) drag.current = { edge: 'left', offset: 0 }
    else if (resizable && Math.abs(u - endU) * width <= EDGE_PX) drag.current = { edge: 'right', offset: 0 }
    else if (u >= startU && u <= endU) drag.current = { edge: 'move', offset: u - startU }
    else drag.current = { edge: 'move', offset: span / 2 }
    controller.pause()
    event.currentTarget.setPointerCapture(event.pointerId)
    move(event)
  }

  const move = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const held = drag.current
    if (held === null) return
    const { u } = placeOf(event.currentTarget, event.clientX)
    const { startU, endU } = controller.view
    if (held.edge === 'left') controller.setView({ startU: clamp(u, 0, endU - MIN_VIEW), endU }, 'scrubber')
    else if (held.edge === 'right') controller.setView({ startU, endU: clamp(u, startU + MIN_VIEW, 1) }, 'scrubber')
    else {
      const span = endU - startU
      const start = clamp(u - held.offset, 0, 1 - span)
      controller.setView({ startU: start, endU: start + span }, 'scrubber')
    }
  }

  const up = (event: ReactPointerEvent<HTMLDivElement>): void => {
    drag.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  return (
    <div className="relative h-[30px] touch-none overflow-hidden rounded-sm bg-rx-bar" style={ON_RIVER} data-testid="minimap" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <canvas ref={canvasRef} className="block h-full w-full" aria-hidden="true" />
      <div ref={brushRef} className="pointer-events-none absolute inset-y-0 border border-rx-dim bg-[rgba(255,255,255,0.10)]" data-testid="minimap-brush" />
    </div>
  )
}

export function PlaybackControls({ controller, mode, startedAt, wallDuration, stepCount, turns, data, grouping = false }: PlaybackControlsProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const fillRef = useRef<HTMLDivElement>(null)
  const readoutRef = useRef<HTMLSpanElement>(null)
  const pressed = useRef(false)
  const off = wallDuration <= 0 || stepCount === 0

  const subscribe = useCallback(
    (onChange: () => void) =>
      controller.subscribe((c) => {
        if (c.what === 'playing') onChange()
      }),
    [controller],
  )
  const playState = useSyncExternalStore(subscribe, () => `${controller.playing ? 'playing' : 'paused'}:${String(controller.speed)}`)
  const playing = playState.startsWith('playing')

  const [axis, setAxis] = useState(controller.axis)
  useEffect(() => {
    setAxis(controller.axis)
    return controller.subscribe((c) => {
      if (c.what === 'axis') setAxis(controller.axis)
    })
  }, [controller])

  const write = useCallback(() => {
    const at = controller.playhead
    const u = at?.u ?? 0
    const offset = at === null ? 0 : clamp(Math.round(at.time - startedAt), 0, wallDuration)
    const text = `${clockText(offset, wallDuration)} / ${clockText(wallDuration, wallDuration)}`
    if (thumbRef.current !== null) thumbRef.current.style.left = percent(u)
    if (fillRef.current !== null) fillRef.current.style.width = percent(u)
    if (readoutRef.current !== null) readoutRef.current.textContent = text
    trackRef.current?.setAttribute('aria-valuenow', String(offset))
    trackRef.current?.setAttribute('aria-valuetext', text)
  }, [controller, startedAt, wallDuration])

  useLayoutEffect(() => {
    write()
    return controller.subscribe((c) => {
      if (c.what === 'playhead') write()
    })
  }, [controller, write, mode])

  const seek = (event: ReactPointerEvent<HTMLDivElement>): void => {
    controller.seekU(placeOf(event.currentTarget, event.clientX).u)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (off || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') controller.stepBy(-1)
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') controller.stepBy(1)
    else if (event.key === 'Home') controller.seekU(0)
    else if (event.key === 'End') controller.seekU(1)
    else if (event.key === ' ') controller.toggle()
    else return
    event.preventDefault()
  }

  const buttons = (
    <>
      <Button variant="icon" size={mode === 'long' ? 'sm' : 'md'} disabled={off} ariaLabel={playing ? 'Pause' : 'Play'} onClick={() => { controller.toggle(); }}>
        {playing ? '❚❚' : '▶'}
      </Button>
      <Button size={mode === 'long' ? 'sm' : 'md'} disabled={off} ariaLabel={`Speed ${String(controller.speed)}×`} onClick={() => { controller.cycleSpeed(); }}>
        {`${String(controller.speed)}×`}
      </Button>
    </>
  )

  const slider = (children: ReactNode, className: string, style?: CSSProperties) => (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={off ? -1 : 0}
      aria-label="Playhead"
      aria-valuemin={0}
      aria-valuemax={wallDuration}
      aria-disabled={off || undefined}
      style={style}
      className={`relative min-w-0 touch-none outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus ${className}`}
      data-testid="playback-slider"
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        if (off || event.button !== 0) return
        pressed.current = true
        event.currentTarget.setPointerCapture(event.pointerId)
        seek(event)
      }}
      onPointerMove={(event) => {
        if (pressed.current) seek(event)
      }}
      onPointerUp={(event) => {
        pressed.current = false
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
      }}
      onPointerCancel={() => {
        pressed.current = false
      }}
    >
      {children}
    </div>
  )

  const readout = <span ref={readoutRef} className="shrink-0 font-mono text-data text-rx-dim tabular-nums" data-testid="playback-readout" />

  if (mode === 'short') {
    return (
      <div className={`flex h-[40px] shrink-0 items-center gap-[10px] px-[14px] ${off ? 'opacity-45' : ''}`} data-testid="playback" data-mode="short">
        {buttons}
        {slider(
          <>
            <div className="absolute inset-x-0 top-1/2 h-[6px] -translate-y-1/2 rounded-full bg-rx-border" />
            <div ref={fillRef} className="absolute left-0 top-1/2 h-[6px] -translate-y-1/2 rounded-full bg-rx-dim" />
            <div ref={thumbRef} className="absolute top-1/2 size-[12px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-rx-fg" data-testid="playback-thumb" />
          </>,
          'h-[20px] flex-1',
        )}
        {readout}
      </div>
    )
  }

  return (
    <div className={`flex shrink-0 flex-col gap-[4px] pt-[4px] pb-[4px] ${off ? 'opacity-45' : ''}`} data-testid="playback" data-mode="long">
      <div className="flex items-center gap-[10px] px-[10px]">
        {buttons}
        {grouping ? <GroupChip controller={controller} /> : null}
        <ColorLegend items={riverLegend(data)} ariaLabel="River legend" className="min-w-0 flex-1" />
        {readout}
      </div>
      <div className="flex flex-col">
        <span className="font-mono text-micro text-rx-dim" style={ON_RIVER}>your turns</span>
        {slider(
          <>
            {axis === null
              ? null
              : turns.map((t) => (
                  <span key={t.id} className="absolute top-[3px] h-[10px] w-px bg-rx-fg hover:w-[2px] hover:bg-rx-focus" style={{ left: percent(uOf(axis, t.startedAt)) }} title={t.previewText.slice(0, TIP_CHARS)} data-testid="turn-tick" />
                ))}
            <div ref={thumbRef} className="absolute inset-y-0 w-[2px] -translate-x-1/2 bg-rx-focus" data-testid="playback-thumb" />
          </>,
          'h-[16px]',
          ON_RIVER,
        )}
      </div>
      <Minimap controller={controller} data={data} />
      <div className="flex justify-between font-mono text-micro text-rx-dim" style={ON_RIVER} aria-hidden="true" data-testid="minimap-dates">
        {axis === null ? <span>&nbsp;</span> : [0, 0.25, 0.5, 0.75, 1].map((u) => <span key={u}>{dayText.format(tOf(axis, u))}</span>)}
      </div>
    </div>
  )
}
