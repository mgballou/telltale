// "Did the requested work ship?" for the goal one run belongs to. The answer comes first, with the
// next step; then the chain of handoffs with the missing one marked; then time and cost over every
// attempt. The reader decides all of it (`getDeliveryView`); this screen only words it.

import type { RunId } from 'agent-logs'
import { useEffect, useState } from 'react'

import { cn } from '@/lib/utils'
import { SIGN } from '../delivery/chain'
import type { Tone } from '../delivery/chain'
import { ChainList, TONE_CLASS } from '../delivery/chain-list'
import { totalsText } from '../delivery/figures'
import { answersRecorded, isKeyed, isLocalRecord, loadSaved, refOf, storeSaved } from '../delivery/goal-store'
import type { Saved } from '../delivery/goal-store'
import { RecordForm } from '../delivery/record-form'
import { useDelivery } from '../delivery/use-delivery'
import type { ReaderClient } from '../reader/api'
import type { DeliveryStatus, DeliveryTotals, DeliveryView } from '../reader/delivery-types'

const ANSWER: Readonly<Record<DeliveryStatus, { readonly text: string; readonly tone: Tone }>> = {
  shipped: { text: 'Shipped', tone: 'good' },
  'not-shipped': { text: 'Not shipped', tone: 'bad' },
  unknown: { text: 'Unknown', tone: 'unsure' },
}

function Answer({ view }: { readonly view: DeliveryView }) {
  const { text, tone } = ANSWER[view.status]
  const { asked } = view
  return (
    <header>
      <p className="font-mono text-data text-rx-dim">Did the requested work ship?</p>
      <div role="status">
        <h1 data-testid="delivery-answer" className="mt-1 flex items-baseline gap-3 font-sans text-hero-kpi text-rx-fg">
          <span aria-hidden="true" className={TONE_CLASS[tone]}>{SIGN[tone]}</span>
          {text}
        </h1>
        <p data-testid="delivery-why" className="mt-1 text-body text-rx-fg [overflow-wrap:anywhere]">{view.why}.</p>
      </div>
      <p data-testid="delivery-next" className="mt-3 text-brand text-rx-fg">
        <span className="font-normal text-rx-dim">Next: </span>{view.next.text}
      </p>
      <p data-testid="delivery-asked" className="mt-3 line-clamp-3 text-body text-rx-dim [overflow-wrap:anywhere]" title={asked.kind === 'unknown' ? undefined : asked.text}>
        {asked.kind === 'unknown' ? `What was asked is unknown: ${asked.why}.` : <>Asked: <span className="text-rx-fg">{asked.text}</span></>}
      </p>
    </header>
  )
}

function Totals({ totals }: { readonly totals: DeliveryTotals }) {
  return (
    <section aria-labelledby="delivery-totals" className="rounded-md border border-rx-border bg-rx-panel">
      <h2 id="delivery-totals" className="border-b border-rx-border px-4 py-2 font-mono text-data text-rx-dim">Cost and time over all attempts</h2>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-x-6 gap-y-4 px-4 py-3">
        {totalsText(totals).map(({ label, value, known, note }) => (
          <div key={label} data-testid="delivery-figure" data-label={label} className="min-w-0">
            <dt className="font-mono text-micro font-normal text-rx-dim">{label}</dt>
            <dd className={cn('font-mono text-kpi tabular-nums', known ? 'text-rx-fg' : 'text-rx-dim')}>{value}</dd>
            {note === null ? null : <dd className="text-data text-rx-dim [overflow-wrap:anywhere]">{note}</dd>}
          </div>
        ))}
      </dl>
    </section>
  )
}

export interface DeliveryScreenProps {
  readonly client: ReaderClient | null
  readonly runId: string
  readonly onOpenRun: (runId: RunId) => void
}

export function DeliveryScreen({ client, runId, onOpenRun }: DeliveryScreenProps) {
  const [saved, setSaved] = useState(loadSaved)
  const [unsaved, setUnsaved] = useState(false)
  // Once used, the form stays open: closing it as the answer changes would drop the keyboard's place.
  const [used, setUsed] = useState(false)
  const state = useDelivery(client, runId, saved)
  const view = state.kind === 'view' ? state.view : null

  const save = (next: Saved): void => {
    setUnsaved(!storeSaved(next))
    setSaved(next)
    setUsed(true)
  }

  // After the DOM shows the answer, so a check that sees the mark can read the page.
  useEffect(() => {
    if (view === null) return
    performance.mark('runs:delivery-page', { detail: { status: view.status, brokenStep: view.brokenHandoff?.step ?? null, attempts: view.attempts.length } })
  }, [view])

  return (
    <div data-testid="screen-delivery" data-state={view?.status ?? state.kind} className="min-h-full bg-rx-field p-5">
      <div className="mx-auto max-w-[960px] space-y-5">
        {state.kind === 'loading' ? <p role="status" className="font-mono text-data text-rx-dim">Loading…</p> : null}
        {state.kind === 'error' ? <p role="alert" className="text-body text-bad">{state.text}</p> : null}
        {view === null ? null : (
          <>
            <Answer view={view} />
            <ChainList view={view} onOpenRun={onOpenRun} />
            <details open={used || view.next.kind === 'use' || view.next.kind === 'review' || view.next.kind === 'link'} className="rounded-md border border-rx-border bg-rx-panel">
              <summary className="cursor-default rounded-md px-4 py-2 font-mono text-data text-rx-dim hover:text-rx-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus">
                Record what the logs do not show
              </summary>
              <RecordForm
                view={view}
                runId={runId}
                links={state.kind === 'view' ? state.links : []}
                records={state.kind === 'view' ? state.records : []}
                uncounted={state.kind === 'view' ? state.uncounted : new Set()}
                onLink={(link) => { save({ ...saved, links: [...saved.links, { openedFrom: runId, link }] }) }}
                onRecord={(record) => {
                  const records = record.kind === 'attempt' && !isKeyed(view)
                    ? saved.records.filter((r) => !isLocalRecord(r, runId))
                    : saved.records
                  const last = view.attempts.at(-1)
                  const answers = record.kind === 'attempt' || last === undefined ? null : refOf(last)
                  save({ ...saved, records: [...records, { openedFrom: runId, record, answers, pullRequests: view.pullRequests, commits: view.commits }] })
                }}
                onRemoveLink={(link) => { save({ ...saved, links: saved.links.filter((l) => l !== link) }) }}
                onRemoveRecord={(record) => {
                  save({ ...saved, records: saved.records.filter((r) => r !== record && !answersRecorded(r, record)) })
                }}
              />
              {unsaved ? <p role="alert" className="px-4 pb-4 text-data text-bad">This window could not store that. It is lost when you leave this page.</p> : null}
            </details>
            <Totals totals={view.totals} />
          </>
        )}
      </div>
    </div>
  )
}
