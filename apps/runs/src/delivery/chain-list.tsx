// The chain on the page: one row a step, the runs behind it, and the missing handoff last.

import type { RunId } from 'agent-logs'

import { Button } from '@/components/primitives/button'
import { UNTITLED } from '@/components/RecordHeader'
import { durationText } from '@/lib/time-format'
import { cn } from '@/lib/utils'
import type { DeliveryRun, DeliveryView } from '../reader/delivery-types'
import { chainOf, missingText, SIGN } from './chain'
import type { Tone } from './chain'
import { runUsageText, startText } from './figures'

export const TONE_CLASS: Readonly<Record<Tone, string>> = { plain: 'text-rx-dim', good: 'text-good', bad: 'text-bad', unsure: 'text-warn' }

const LINK =
  'max-w-full cursor-default rounded-sm text-left font-sans text-body text-rx-fg underline decoration-rx-border-strong underline-offset-2 [overflow-wrap:anywhere] hover:decoration-rx-fg ' +
  'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus'

export const titleOf = (run: DeliveryRun): string => (run.found.kind === 'missing' ? 'Run not in the index' : run.found.title.trim() || UNTITLED)

interface RunLineProps {
  readonly run: DeliveryRun
  readonly usage: boolean
  readonly note?: string
  readonly onOpenRun: (runId: RunId) => void
}

/** A run by its title, which opens it, with its own usage the first time the page names it. */
function RunLine({ run, usage, note, onOpenRun }: RunLineProps) {
  const { found } = run
  return (
    <div className="mt-1 min-w-0">
      {found.kind === 'missing' ? (
        <span className="font-sans text-body text-rx-dim">{titleOf(run)}</span>
      ) : (
        <button type="button" title={titleOf(run)} className={LINK} onClick={() => { onOpenRun(run.runId) }}>
          <span className="line-clamp-2">{titleOf(run)}</span>
        </button>
      )}
      <p className="font-mono text-micro font-normal text-rx-dim">
        {[
          ...(found.kind === 'missing' ? [] : [found.primaryModel === 'unknown' ? 'model unknown' : found.primaryModel, found.sourceLabel]),
          ...(usage ? [runUsageText(found)] : []),
          ...(usage && run.servesOtherGoals ? ['also worked on another pull request; all of its usage counts here'] : []),
          ...(note === undefined ? [] : [note]),
        ].join(' · ')}
      </p>
    </div>
  )
}

export function ChainList({ view, onOpenRun }: { readonly view: DeliveryView; readonly onOpenRun: (runId: RunId) => void }) {
  const steps = chainOf(view)
  const runs = new Map(view.runs.map((run) => [run.runId, run]))
  const firstStep = new Map<RunId, string>()
  for (const step of steps) for (const id of step.runIds) if (!firstStep.has(id)) firstStep.set(id, step.key)
  const others = view.runs.filter((run) => !firstStep.has(run.runId))
  const broken = view.brokenHandoff
  const brokenRun = broken?.runId == null ? undefined : runs.get(broken.runId)
  const tone: Tone = broken?.state === 'broken' ? 'bad' : 'unsure'

  return (
    <section aria-labelledby="delivery-chain" className="rounded-md border border-rx-border bg-rx-panel">
      <h2 id="delivery-chain" className="border-b border-rx-border px-4 py-2 font-mono text-data text-rx-dim">What happened</h2>
      <ol aria-label="Handoffs, oldest first" className="px-4">
        {steps.map((step) => (
          <li key={step.key} data-testid="delivery-step" className="grid grid-cols-[16px_minmax(0,1fr)] gap-x-3 border-b border-rx-border py-3 last:border-b-0">
            <span aria-hidden="true" className={cn('font-mono text-body', TONE_CLASS[step.tone])}>{SIGN[step.tone]}</span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                <p className="text-body text-rx-fg">
                  <span className="text-rx-dim">{step.label}: </span>
                  <span className="font-semibold">{step.result}</span>
                </p>
                <p className="font-mono text-micro font-normal text-rx-dim">
                  {step.waited === null ? null : `${durationText(step.waited)} later · `}
                  <time dateTime={new Date(step.at).toISOString()}>{startText(step.at)}</time>
                </p>
              </div>
              {step.notes.length === 0 ? null : <p className="font-sans text-data text-rx-dim">{step.notes.join('; ')}</p>}
              {step.label.startsWith('Attempt') && step.runIds.length === 0 ? <p className="font-sans text-data text-rx-dim">Est. $ and tokens unknown</p> : null}
              {step.runIds.map((id) => {
                const run = runs.get(id)
                return run === undefined ? null : <RunLine key={id} run={run} usage={firstStep.get(id) === step.key} onOpenRun={onOpenRun} />
              })}
            </div>
          </li>
        ))}
        {broken === null ? null : (
          <li data-testid="delivery-broken" className={cn('-mx-[13px] my-3 grid grid-cols-[16px_minmax(0,1fr)] gap-x-3 rounded-md border border-dashed px-3 py-3', broken.state === 'broken' ? 'border-bad' : 'border-warn')}>
            <span aria-hidden="true" className={cn('font-mono text-body', TONE_CLASS[tone])}>{SIGN[tone]}</span>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="min-w-0">
                <p className={cn('font-mono text-micro', TONE_CLASS[tone])}>{broken.state === 'broken' ? 'First broken handoff' : 'First unproven handoff'}</p>
                <p className="text-body font-semibold text-rx-fg">{missingText(broken)}</p>
                {view.gaps.slice(1).map((gap) => <p key={gap} className="text-data text-rx-dim">{gap}</p>)}
              </div>
              {brokenRun?.found.kind === 'indexed' ? (
                <Button ariaLabel={`Open the run before it: ${titleOf(brokenRun)}`} onClick={() => { onOpenRun(brokenRun.runId) }}>Open the run before it</Button>
              ) : null}
            </div>
          </li>
        )}
      </ol>
      {others.length === 0 ? null : (
        <div className="border-t border-rx-border px-4 py-3" data-testid="delivery-others">
          <h3 className="font-mono text-micro text-rx-dim">Other runs of this goal</h3>
          {others.map((run) => {
            const counted = run.roles.some((role) => role !== 'mention')
            return <RunLine key={run.runId} run={run} usage={counted} note={counted ? 'recorded, but it could not be placed in the chain' : 'did none of the steps above, so no total counts it'} onOpenRun={onOpenRun} />
          })}
        </div>
      )}
    </section>
  )
}
