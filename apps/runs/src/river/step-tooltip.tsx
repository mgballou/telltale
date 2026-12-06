// The step tooltip over the river.
//
// React hears only when the hovered step changes: the scene calls `onHoverStep` once per change.
// The card shows at the dot, +14 px, est. $ first, then tokens, then number · tool · time ·
// summary. It hides when the pointer leaves the dot, while the river pans, and on a wheel zoom.
// Each change is flushed from a microtask, so the card is in the DOM before the next frame paints.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { flushSync } from 'react-dom'

import { Tooltip } from '@/components/primitives/tooltip'
import type { StepTooltipData } from '@/components/primitives/tooltip'

import type { StepRow } from '../reader/api'
import type { ReaderStep, RiverStep } from './model'

export const stepTooltipOf = (row: StepRow): StepTooltipData => ({
  kind: 'step',
  sequenceIndex: row.sequenceIndex,
  category: row.category,
  startedAt: row.startedAt,
  tokenShareTotal: row.tokenShareTotal,
  costShare: row.costShare,
  summary: row.summary,
  ...(row.tokenShare.kind === 'unmeasured' ? { tokensUnmeasured: true } : {}),
})

type Anchor = { readonly x: number; readonly y: number } | null

interface Shown {
  readonly row: StepRow
  readonly anchor: { readonly x: number; readonly y: number }
}

export interface StepTooltip {
  /** For `RiverScene`'s `onHoverStep`. */
  readonly onHoverStep: (step: RiverStep | null, anchor: Anchor) => void
  readonly tooltip: ReactElement
}

const isReaderStep = (step: RiverStep): step is ReaderStep => 'row' in step

export function useStepTooltip(): StepTooltip {
  const [shown, setShown] = useState<Shown | null>(null)
  const shownRef = useRef<Shown | null>(null)

  const commit = useCallback((next: Shown | null) => {
    if (next === shownRef.current) return
    shownRef.current = next
    queueMicrotask(() => {
      flushSync(() => {
        setShown(shownRef.current)
      })
    })
  }, [])

  const onHoverStep = useCallback(
    (step: RiverStep | null, anchor: Anchor) => {
      if (step === null || anchor === null || !isReaderStep(step)) {
        commit(null)
        return
      }
      if (shownRef.current?.row.id === step.row.id) return
      commit({ row: step.row, anchor })
    },
    [commit],
  )

  useEffect(() => {
    const hide = (): void => {
      commit(null)
    }
    window.addEventListener('wheel', hide, { capture: true, passive: true })
    return () => {
      window.removeEventListener('wheel', hide, { capture: true })
    }
  }, [commit])

  // A mark per shown card, so a check can match it to the dot it hovered.
  useEffect(() => {
    if (shown !== null) performance.mark('runs:step-tooltip', { detail: { stepId: shown.row.id, sequenceIndex: shown.row.sequenceIndex } })
  }, [shown])

  const tooltip = <Tooltip open={shown !== null} anchor={shown?.anchor ?? null} content={shown === null ? null : stepTooltipOf(shown.row)} />
  return { onHoverStep, tooltip }
}
