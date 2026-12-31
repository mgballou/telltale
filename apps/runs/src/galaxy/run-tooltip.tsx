// The run tooltip over the galaxy field.
//
// The scene calls `onHoverRun` when the hovered dot changes, including after a view refresh.
// The pointer's place lives in a ref. The card shows at the
// pointer, +14 px, and stays put while the pointer stays on the same dot. It hides while the
// field pans (the scene drops the hover), on a wheel zoom, and on Esc, F and a double-click (the
// camera's eases), and shows again at the pointer on its next move if a run is still under it.
//
// Each change is flushed at once, from a microtask after the event that caused it, so the card
// is in the DOM before the next frame paints. The microtask keeps `flushSync` out of React's own
// effects: a new view can move the hover from inside one.
//
// The arrow keys give the same card, at the dot in place of the pointer, whatever the pointer last did.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { flushSync } from 'react-dom'

import { Tooltip } from '@/components/primitives/tooltip'
import type { RunTooltipData } from '@/components/primitives/tooltip'

import type { HoverVia } from './galaxy-scene'
import type { GalaxyRow } from './layout'

export const runTooltipOf = (row: GalaxyRow): RunTooltipData => ({
  kind: 'run',
  costEstimate: row.costEstimate,
  tokensTotal: row.tokensTotal,
  tokensUnmeasured: row.unmeasuredTokens?.kind === 'unmeasured',
  title: row.title,
  projectName: row.projectName,
  primaryModel: row.primaryModel,
  startedAt: row.startedAt,
  wallDuration: row.wallDuration,
  subAgentCount: row.subAgentCount,
  sourceLabel: row.sourceLabel,
})

interface Shown {
  readonly row: GalaxyRow
  readonly anchor: { readonly x: number; readonly y: number }
  /** Hidden by a wheel zoom, Esc, F or a double-click until the pointer moves again. */
  readonly hidden: boolean
}

type Anchor = { readonly x: number; readonly y: number } | null

export interface RunTooltip {
  /** For `GalaxyField`'s `onHoverRun`. */
  readonly onHoverRun: (run: GalaxyRow | null, dotAnchor: Anchor, via?: HoverVia) => void
  readonly tooltip: ReactElement
}

export function useRunTooltip(): RunTooltip {
  const [shown, setShown] = useState<Shown | null>(null)
  const shownRef = useRef<Shown | null>(null)
  const pointerRef = useRef<Anchor>(null)
  const suppressedRef = useRef(false)

  const commit = useCallback((next: Shown | null) => {
    if (next === shownRef.current) return
    shownRef.current = next
    queueMicrotask(() => {
      flushSync(() => {
        setShown(shownRef.current)
      })
    })
  }, [])

  const onHoverRun = useCallback(
    (run: GalaxyRow | null, dotAnchor: Anchor, via: HoverVia = 'pointer') => {
      if (run === null || dotAnchor === null) {
        commit(null)
        return
      }
      if (via === 'key') {
        commit({ row: run, anchor: dotAnchor, hidden: false })
        return
      }
      const hidden = suppressedRef.current
      const s = shownRef.current
      if (s?.row.runId === run.runId && s.hidden === hidden) {
        if (s.row !== run) commit({ ...s, row: run })
        return
      }
      commit({ row: run, anchor: pointerRef.current ?? dotAnchor, hidden })
    },
    [commit],
  )

  useEffect(() => {
    // A camera move hides the card until the pointer moves, even if the move slides another dot under it.
    const hide = (): void => {
      suppressedRef.current = true
      const s = shownRef.current
      if (s !== null && !s.hidden) commit({ ...s, hidden: true })
    }
    const onMove = (event: PointerEvent): void => {
      pointerRef.current = { x: event.clientX, y: event.clientY }
      if (event.buttons !== 0) return
      suppressedRef.current = false
      const s = shownRef.current
      // Back at the pointer if the run is still under it; the scene's own listener, after this one, says if it is not.
      if (s?.hidden === true) commit({ ...s, anchor: pointerRef.current, hidden: false })
    }
    // Esc flies the camera out, and F and a double-click fly it in: each slides dots under
    // a still pointer for 300 ms, as a wheel does. Ignore inputs, dialogs and modified keys, as
    // GalaxyScene does.
    const onKey = (event: KeyboardEvent): void => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="dialog"]') !== null)) return
      if (event.key === 'Escape' || event.key === 'f' || event.key === 'F') hide()
    }
    window.addEventListener('pointermove', onMove, { capture: true, passive: true })
    window.addEventListener('wheel', hide, { capture: true, passive: true })
    window.addEventListener('dblclick', hide, { capture: true, passive: true })
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointermove', onMove, { capture: true })
      window.removeEventListener('wheel', hide, { capture: true })
      window.removeEventListener('dblclick', hide, { capture: true })
      window.removeEventListener('keydown', onKey)
    }
  }, [commit])

  // A mark per shown card, so a check can time it against the pointer event without a hook.
  useEffect(() => {
    if (shown !== null && !shown.hidden) performance.mark('runs:run-tooltip', { detail: { runId: shown.row.runId } })
  }, [shown])

  const tooltip = <Tooltip open={shown !== null && !shown.hidden} anchor={shown?.anchor ?? null} content={shown === null ? null : runTooltipOf(shown.row)} />
  return { onHoverRun, tooltip }
}
