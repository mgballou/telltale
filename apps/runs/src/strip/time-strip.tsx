// `TimeStrip`: the Index's bottom strip. The caption on
// the left, under the rail: `Runs per day` and the range's dates. On the right, a canvas of real
// daily counts (StripScene) with a two-handle brush. The handles are sliders a keyboard and a
// screen reader can use: Left and Right move one a day, Home and End give back the whole range.
//
// React renders the caption, the handles' labels and values, and the hover tooltip; the scene
// draws, places the handles and runs a drag. What the strip drew goes
// straight to `data-state` on its box, as JSON counts, not through React state.

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'

import { cn } from '@/lib/utils'

import type { IndexView } from '../reader/api'
import { captionOf, dayText, nudge, pickOfSpan, spanOfBrush } from './strip-layout'
import type { DayPick, DaySpan } from './strip-layout'
import { StripScene, readStripPalette } from './strip-scene'
import type { StripMeta, StripSearch, TimeStripState } from './strip-scene'

export const STRIP_TITLE = 'Runs per day'

export interface TimeStripProps {
  readonly view: IndexView | null
  readonly meta: StripMeta | null
  readonly timeZone: string
  /** The search palette's matches per day while it shows some. */
  readonly search?: StripSearch | null
  /** The person picked days (null: the whole range). The Index asks `getIndexView` with them. */
  readonly onPick: (pick: DayPick | null) => void
  /** The Index's last ask failed, so a brush sent with it was never applied. Each failure is a new object. */
  readonly failure?: object | null
}

const HANDLE = cn(
  'absolute z-10 h-6 w-1.5 cursor-ew-resize rounded-full border border-rx-bar bg-rx-dim',
  'hover:bg-rx-fg focus-visible:bg-rx-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-rx-focus',
)

function writeState(el: HTMLElement | null, state: TimeStripState): void {
  if (el === null) return
  el.dataset['state'] = JSON.stringify(state)
}

export function TimeStrip({ view, meta, timeZone, search = null, onPick, failure = null }: TimeStripProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const startRef = useRef<HTMLDivElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<StripScene | null>(null)
  const viewRef = useRef(view)
  const metaRef = useRef(meta)
  const pickRef = useRef(onPick)
  const [hover, setHover] = useState<{ readonly column: number; readonly x: number } | null>(null)

  useEffect(() => {
    viewRef.current = view
    metaRef.current = meta
    pickRef.current = onPick
  }, [view, meta, onPick])

  useEffect(() => {
    const box = boxRef.current
    const canvas = canvasRef.current
    const start = startRef.current
    const end = endRef.current
    if (box === null || canvas === null || start === null || end === null) return
    const scene = new StripScene(box, canvas, {
      palette: readStripPalette(document.documentElement),
      timeZone,
      handles: { start, end },
      onCommit: (span) => {
        pickRef.current(pickOfSpan(viewRef.current?.dailyStrip ?? [], span))
      },
      onHover: (column, x) => {
        setHover(column === null ? null : { column, x })
      },
      onState: (state) => {
        writeState(rootRef.current, state)
      },
    })
    sceneRef.current = scene
    // A new zone rebuilds the scene; it starts from the view already here.
    scene.setView(viewRef.current, metaRef.current)
    return () => {
      sceneRef.current = null
      scene.destroy()
    }
  }, [timeZone])

  useEffect(() => {
    sceneRef.current?.setView(view, meta)
  }, [view, meta])

  // After the zone effect, so a rebuilt scene gets the matches too.
  useEffect(() => {
    sceneRef.current?.setSearch(search)
  }, [search, timeZone])

  useEffect(() => {
    if (failure !== null) sceneRef.current?.cancelPending()
  }, [failure])

  const days = view?.dailyStrip ?? []
  const committed = spanOfBrush(days, view?.brushRange ?? null)
  const first = committed?.first ?? 0
  const last = committed?.last ?? Math.max(0, days.length - 1)
  const valueText = (i: number): string => {
    const d = days[i]
    return d === undefined ? '' : dayText(timeZone, d.date, true)
  }

  const onKey =
    (handle: 'start' | 'end') =>
    (event: KeyboardEvent<HTMLDivElement>): void => {
      const scene = sceneRef.current
      if (scene === null || days.length === 0) return
      const now: DaySpan = scene.span() ?? { first: 0, last: days.length - 1 }
      switch (event.key) {
        case 'ArrowLeft':
          scene.commit(nudge(now, handle, -1, days.length))
          break
        case 'ArrowRight':
          scene.commit(nudge(now, handle, 1, days.length))
          break
        case 'Home':
        case 'End':
          scene.commit(null)
          break
        default:
          return
      }
      event.preventDefault()
    }

  const hovered = hover === null ? undefined : days[hover.column]

  return (
    <div ref={rootRef} className="grid h-full min-h-0 grid-cols-[220px_minmax(0,1fr)]" data-testid="time-strip">
      <div className="flex min-w-0 flex-col justify-center gap-0.5 px-[var(--rx-space-lg)]">
        <span className="font-mono text-data text-rx-fg">{STRIP_TITLE}</span>
        <span className="truncate font-mono text-micro text-rx-dim" data-testid="strip-caption">
          {captionOf(days, timeZone)}
        </span>
      </div>
      <div ref={boxRef} className="relative min-w-0 touch-none select-none" data-testid="strip-box">
        <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" aria-hidden="true" data-testid="strip-canvas" />
        <div
          ref={startRef}
          role="slider"
          tabIndex={days.length > 0 ? 0 : -1}
          aria-label="Start date"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, days.length - 1)}
          aria-valuenow={first}
          aria-valuetext={valueText(first)}
          className={HANDLE}
          data-testid="strip-handle-start"
          onKeyDown={onKey('start')}
        />
        <div
          ref={endRef}
          role="slider"
          tabIndex={days.length > 0 ? 0 : -1}
          aria-label="End date"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, days.length - 1)}
          aria-valuenow={last}
          aria-valuetext={valueText(last)}
          className={HANDLE}
          data-testid="strip-handle-end"
          onKeyDown={onKey('end')}
        />
        {hover !== null && hovered !== undefined ? (
          <div
            role="tooltip"
            className="pointer-events-none absolute bottom-full z-20 mb-1 -translate-x-1/2 rounded-[var(--rx-radius-md)] border border-rx-border-strong bg-rx-panel px-2 py-1 font-mono text-micro whitespace-nowrap text-rx-fg"
            style={{ left: hover.x }}
            data-testid="strip-tooltip"
          >
            {dayText(timeZone, hovered.date)} · {String(hovered.visibleRuns)} {hovered.visibleRuns === 1 ? 'run' : 'runs'}
          </div>
        ) : null}
      </div>
    </div>
  )
}
