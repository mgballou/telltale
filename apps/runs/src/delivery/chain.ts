// The chain a delivery view draws: every handoff in order, then the first one that is missing.
// Pure, so the words for each fact can be tested without a page. A sign goes with each word:
// no step is told apart by color alone.

import type { Instant, RunId } from 'agent-logs'

import type { BrokenHandoff, DeliveryAttempt, DeliveryReview, DeliveryUse, DeliveryView } from '../reader/delivery-types'

export type Tone = 'plain' | 'good' | 'bad' | 'unsure'

export const SIGN: Readonly<Record<Tone, string>> = { plain: '•', good: '✓', bad: '✕', unsure: '?' }

export interface ChainStep {
  readonly key: string
  readonly label: string
  readonly tone: Tone
  readonly result: string
  /** What qualifies the result: how it is known, and why it may not count. */
  readonly notes: readonly string[]
  readonly runIds: readonly RunId[]
  readonly at: Instant
  /** Milliseconds since the step before; null for the first. */
  readonly waited: number | null
}

const present = (...notes: readonly (string | false)[]): readonly string[] => notes.filter((n) => n !== false)

type Placed = Omit<ChainStep, 'key' | 'waited'>

function attemptStep(attempt: DeliveryAttempt): Placed {
  return {
    label: `Attempt ${String(attempt.number)}`,
    tone: 'plain',
    result: attempt.commit === null ? 'Handed over, commit not shown' : `Handed over ${attempt.commit.slice(0, 7)}`,
    notes: attempt.turnEnded.kind === 'unmeasured' ? [attempt.turnEnded.why] : ['the run finished its turn'],
    runIds: attempt.runIds,
    at: attempt.at,
  }
}

const REVIEWED: Readonly<Record<DeliveryReview['answer'], string>> = { approved: 'Approved', 'changes-requested': 'Asked for changes', commented: 'Commented, with no answer' }

function reviewStep(review: DeliveryReview): Placed {
  const { answer, confirmed, separate, source } = review
  const counts = confirmed && (separate || answer !== 'approved')
  return {
    label: 'Review',
    tone: answer === 'commented' ? 'plain' : !counts ? 'unsure' : answer === 'approved' ? 'good' : 'bad',
    result: REVIEWED[answer],
    notes: present(
      !confirmed && 'the log does not show that it was sent',
      !separate && (answer === 'approved' ? 'by the run that made the attempt, so it does not count' : 'by the run that made the attempt'),
      source === 'recorded' && 'you recorded this',
    ),
    runIds: [review.runId],
    at: review.at,
  }
}

function useStep(use: DeliveryUse): Placed {
  const counts = use.counts.kind === 'yes'
  return {
    label: 'Use',
    tone: !counts ? 'unsure' : use.result === 'worked' ? 'good' : 'bad',
    result: use.result === 'worked' ? 'It worked' : 'It failed',
    notes: present(use.counts.kind === 'no' && `does not count: ${use.counts.why}`, use.runId === null && 'outside any run', 'you recorded this'),
    runIds: use.runId === null ? [] : [use.runId],
    at: use.at,
  }
}

export function chainOf(view: DeliveryView): readonly ChainStep[] {
  const steps = view.attempts.flatMap((attempt) => [
    attemptStep(attempt),
    ...[...attempt.reviews.map(reviewStep), ...attempt.uses.map(useStep)].sort((a, b) => a.at - b.at),
  ])
  for (const merge of view.merges) {
    const step: Placed = {
      label: 'Merge',
      tone: merge.confirmed ? 'plain' : 'unsure',
      result: 'Merged',
      notes: present(!merge.confirmed && 'the log does not show that it went through', 'a merge is not a use'),
      runIds: [merge.runId],
      at: merge.at,
    }
    const later = steps.findIndex((s) => s.at > merge.at)
    steps.splice(later === -1 ? steps.length : later, 0, step)
  }
  return steps.map((step, i) => {
    const before = steps[i - 1]
    return { ...step, key: `${String(i)}-${step.label}`, waited: before === undefined ? null : Math.max(0, step.at - before.at) }
  })
}

/** What is missing at the end of the chain, in a few words. The answer above it says why. */
export function missingText({ step, state }: BrokenHandoff): string {
  switch (step) {
    case 'correction':
      return 'No correction followed the review'
    case 'use':
      return state === 'broken' ? 'No fix followed the failed use' : 'No use that counts is recorded'
    case 'review':
      return 'No review answer is shown'
    case 'attempt':
      return 'A link is missing'
  }
}
