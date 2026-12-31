// Going from one failed step to the next. The reply names every failed step of the run, so a jump
// works on pages the table and the river have not read yet: the shared selection moves, and each
// view brings its own rows in.

import type { SessionId } from 'agent-logs'
import { useEffect } from 'react'

import type { FailedStep, RecordView } from '../reader/api'
import { momentOf } from './controller'
import type { RecordController, Selection } from './controller'

/** The keys: playback and the river take the arrows, Home, End and Space; the table those and Enter. */
export const NEXT_FAILURE_KEY = 'n'
export const PREVIOUS_FAILURE_KEY = 'p'

/** The failure `dir` of the selection, in the table's order; null past either end. With nothing selected, the first or the last. */
export function failureFrom(failed: readonly FailedStep[], selection: Selection | null, dir: -1 | 1): FailedStep | null {
  if (selection === null) return (dir > 0 ? failed[0] : failed.at(-1)) ?? null
  // A wait comes after the steps that start with it.
  const number = selection.kind === 'step' ? selection.sequenceIndex : Number.POSITIVE_INFINITY
  const side = (f: FailedStep): number => f.startedAt - selection.at || f.sequenceIndex - number
  return (dir > 0 ? failed.find((f) => side(f) > 0) : failed.findLast((f) => side(f) < 0)) ?? null
}

/** The selection's place among the failures, from 1; null when it is not one. */
export function failurePlace(failed: readonly FailedStep[], selection: Selection | null): number | null {
  if (selection?.kind !== 'step') return null
  const i = failed.findIndex((f) => f.id === selection.id)
  return i < 0 ? null : i + 1
}

export function selectFailure(controller: RecordController, failure: FailedStep | null | undefined, root: SessionId): void {
  if (failure === null || failure === undefined) return
  controller.select(momentOf({ ...failure, agent: failure.sessionId === root ? null : failure.sessionId }), 'failures')
}

export function goToFailure(controller: RecordController, view: RecordView, dir: -1 | 1): void {
  selectFailure(controller, failureFrom(view.failures.steps, controller.selection, dir), view.run.rootSession.id)
}

/** True where a letter is text, or belongs to an open dialog such as the search palette. */
function takesLetters(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"]') !== null) return true
  return target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null
}

/** `n` and `p` anywhere on the record page. */
export function useFailureKeys(controller: RecordController, view: RecordView | null): void {
  useEffect(() => {
    if (view === null || view.failures.steps.length === 0) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key !== NEXT_FAILURE_KEY && event.key !== PREVIOUS_FAILURE_KEY) return
      if (takesLetters(event.target)) return
      event.preventDefault()
      goToFailure(controller, view, event.key === NEXT_FAILURE_KEY ? 1 : -1)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [controller, view])
}

/** For a command's failures in a row: `failed 6 times` on the first, then `2 of 6` and on. Null for a lone failure. */
export function streakText(failure: FailedStep | undefined): string | null {
  const streak = failure?.streak ?? null
  if (streak === null) return null
  const of = streak.of.toLocaleString('en-US')
  return streak.nth === 1 ? `failed ${of} times` : `${streak.nth.toLocaleString('en-US')} of ${of}`
}
