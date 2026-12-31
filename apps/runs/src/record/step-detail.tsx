// `StepDetail`: the record page's lower right. The selected step in full, read from the reader:
// a command and its output with failing lines in red, an edit's file, line counts and diff, the
// file a read opened, or a web query. A selected wait shows its length, when it ran and the
// prompt that ended it.

import type { Step, StepId, Wait } from 'agent-logs'
import { stepId as stepIdOf } from 'agent-logs'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'

import { durationText } from '@/lib/time-format'
import { costText } from '@/lib/usage-format'

import type { FailedStep, ReaderClient, RecordView } from '../reader/api'
import { agentNames } from '../river/model'
import type { RecordController } from './controller'
import { diffLines } from './diff-lines'
import { useSelection } from './use-selection'

export const DETAIL_EMPTY_TEXT = 'Click a dot or select a row to inspect a step.'
export const DETAIL_NO_STEPS_TEXT = 'This run has no steps to inspect.'
export const DETAIL_LOADING_TEXT = 'Loading step payload…'

/** While playing, the detail reads a step at most this often. */
const PLAY_EVERY_MS = 250
/** The most lines of output or diff drawn; the reader sends up to 256 KB. */
const MAX_LINES = 2000

interface Read {
  readonly id: StepId
  readonly step: Step | null
  readonly error: string | null
}

/** `getStepDetail` for the selected step. The step before it stays shown until the next lands. */
function useStepDetail(client: ReaderClient | null, view: RecordView, id: string | null): Read | null {
  const [read, setRead] = useState<Read | null>(null)
  useEffect(() => {
    if (id === null || client === null) return
    const controller = new AbortController()
    const stepId = stepIdOf(id)
    void client.getStepDetail({ runId: view.run.id, stepId }, { signal: controller.signal }).then((reply) => {
      if (controller.signal.aborted) return
      setRead(reply.ok ? { id: stepId, step: reply.value, error: null } : { id: stepId, step: null, error: `Could not read this step (${reply.error.kind}).` })
    })
    return () => {
      controller.abort()
    }
  }, [client, view, id])
  return id === null ? null : read
}

const BOX = 'rounded-sm border border-rx-border bg-rx-bar px-[10px] py-[6px]'

function more(count: number): ReactNode {
  return count <= MAX_LINES ? null : <div className="text-rx-dim">{`${(count - MAX_LINES).toLocaleString('en-US')} more lines not shown`}</div>
}

function Output({ step }: { readonly step: Step }) {
  const text = step.outputPreview ?? ''
  if (text === '') return null
  const lines = text.replace(/\n$/, '').split('\n')
  return (
    <div className={`${BOX} overflow-x-auto`} data-testid="detail-output" data-lines={lines.length}>
      {lines.slice(0, MAX_LINES).map((line, i) => {
        // The log's own result says whether the step failed; the words only pick the lines to point at.
        const fail = step.isError && /error|fail/i.test(line)
        return (
          <div key={i} data-line="" data-fail={fail || undefined} className={`min-h-[1.4em] whitespace-pre ${fail ? 'text-bad' : ''}`}>
            {line}
          </div>
        )
      })}
      {more(lines.length)}
    </div>
  )
}

function Diff({ text }: { readonly text: string }) {
  const lines = diffLines(text)
  return (
    <div className="overflow-x-auto rounded-sm border border-rx-border" data-testid="detail-diff" data-lines={lines.length}>
      {lines.slice(0, MAX_LINES).map((l, i) => (
        <div key={i} data-line={l.kind} className={`flex whitespace-pre ${l.kind === 'add' ? 'bg-[var(--rx-diff-add-bg)] text-good' : l.kind === 'del' ? 'bg-[var(--rx-diff-del-bg)] text-bad' : l.kind === 'meta' ? 'text-rx-dim' : ''}`}>
          <span className="w-[44px] shrink-0 pr-[8px] text-right text-rx-dim select-none">{l.no ?? ''}</span>
          <span>{`${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'context' ? ' ' : ''}${l.text}`}</span>
        </div>
      ))}
      {more(lines.length)}
    </div>
  )
}

function Files({ step }: { readonly step: Step }) {
  if (step.filesTouched.length === 0) return null
  return (
    <div className={`${BOX} flex justify-between gap-[10px]`} data-testid="detail-file">
      <span className="min-w-0 break-all">{step.filesTouched.join('\n')}</span>
      {step.category === 'Edit' ? (
        <span className="shrink-0">
          <span className="text-good">{`+${String(step.diffStats.added)}`}</span> <span className="text-bad">{`-${String(step.diffStats.removed)}`}</span>
        </span>
      ) : null}
    </div>
  )
}

const seconds = (ms: number): string => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : durationText(ms))

function StepBody({ step, lane, streak }: { readonly step: Step; readonly lane: string | null; readonly streak: FailedStep['streak'] }) {
  const parts = [`Step ${step.sequenceIndex.toLocaleString('en-US')}`, step.category === 'Agent' ? 'Sub-agent' : step.category]
  if (step.duration !== null) parts.push(seconds(step.duration))
  parts.push(costText(step.costShare).lead, step.tokenShare.kind === 'measured' ? `${step.tokenShareTotal.toLocaleString('en-US')} tok` : 'tokens unmeasured')
  return (
    <>
      <div className="flex flex-wrap items-center gap-[8px]">
        <h2 className="font-sans text-[14px] font-semibold text-rx-fg" title={step.costShare.kind === 'priced' ? undefined : step.costShare.why}>
          {parts.join(' · ')}
        </h2>
        {lane === null ? null : (
          <span className="rounded-sm border border-rx-border px-[6px] text-micro text-rx-dim" data-testid="detail-lane">
            {lane}
          </span>
        )}
        {step.isError ? <span className="rounded-sm border border-bad px-[6px] text-micro text-bad">ERROR</span> : null}
        {streak === null ? null : (
          <span className="text-rx-dim" data-testid="detail-streak">
            {`this command failed ${streak.of.toLocaleString('en-US')} times in a row; this is ${streak.nth.toLocaleString('en-US')} of ${streak.of.toLocaleString('en-US')}`}
          </span>
        )}
      </div>
      {step.category === 'Command' ? (
        <div className={`${BOX} whitespace-pre-wrap break-all`} data-testid="detail-command">
          {step.command}
        </div>
      ) : null}
      {step.category === 'Web' && step.queryOrUrl !== null ? (
        <div className={`${BOX} break-all`} data-testid="detail-query">
          {step.queryOrUrl}
        </div>
      ) : null}
      {step.category === 'Agent' || step.category === 'Other' ? <div className="text-rx-dim">{`${step.rawToolName} · ${step.summary}`}</div> : null}
      <Files step={step} />
      {step.category === 'Edit' && step.diffPreview !== null && step.diffPreview !== undefined ? <Diff text={step.diffPreview} /> : <Output step={step} />}
    </>
  )
}

function WaitBody({ wait, prompt }: { readonly wait: Wait; readonly prompt: string | null }) {
  const time = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  return (
    <>
      <h2 className="font-sans text-[14px] font-semibold text-wait">{`Wait · ${durationText(wait.duration)}`}</h2>
      <div className="text-rx-dim" data-testid="detail-wait-span">{`${time.format(wait.startedAt).replace(',', '')} to ${time.format(wait.endedAt).replace(',', '')}`}</div>
      {prompt === null ? null : (
        <div className={`${BOX} whitespace-pre-wrap`} data-testid="detail-prompt">
          {prompt}
        </div>
      )}
    </>
  )
}

export interface StepDetailProps {
  readonly client: ReaderClient | null
  readonly view: RecordView
  readonly controller: RecordController
}

export function StepDetail({ client, view, controller }: StepDetailProps) {
  const selection = useSelection(controller, PLAY_EVERY_MS)
  const stepSelected = selection?.kind === 'step' ? selection.id : null
  const read = useStepDetail(client, view, stepSelected)
  const wait = selection?.kind === 'wait' ? view.waits.find((w) => w.id === selection.id) : undefined
  const step = read?.step ?? null
  const lane = step === null || step.sessionId === view.run.rootSession.id ? null : (agentNames(view.subAgents).get(step.sessionId) ?? 'sub-agent')

  let body: ReactNode
  let kind = 'empty'
  if (wait !== undefined) {
    kind = 'Wait'
    body = <WaitBody wait={wait} prompt={view.turns.find((t) => t.id === wait.turnId)?.previewText ?? null} />
  } else if (stepSelected === null) {
    body = <p className="text-rx-dim">{view.run.stepCount === 0 ? DETAIL_NO_STEPS_TEXT : DETAIL_EMPTY_TEXT}</p>
  } else if (read === null) {
    kind = 'loading'
    body = <p className="text-rx-dim">{DETAIL_LOADING_TEXT}</p>
  } else if (step === null) {
    kind = 'error'
    body = (
      <p role="alert" className="border border-bad px-[10px] py-[6px] text-bad">
        {read.error}
      </p>
    )
  } else {
    kind = step.category
    body = <StepBody step={step} lane={lane} streak={view.failures.steps.find((f) => f.id === step.id)?.streak ?? null} />
  }

  return (
    // Focusable, so a long output or diff scrolls from the keyboard.
    <section aria-label="Step detail" tabIndex={0} className="flex h-full min-h-0 flex-col gap-[8px] overflow-auto px-[12px] py-[10px] font-mono text-data text-rx-fg outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus" data-testid="step-detail" data-kind={kind} data-step={step?.id ?? wait?.id ?? ''}>
      {body}
    </section>
  )
}
