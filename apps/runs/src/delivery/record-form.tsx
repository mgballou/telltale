// What the person knows and the logs do not: a use, a review's answer or a missing link. The next
// step asks for these, so this sits under it. Each one can be taken back.

import { commitId, instant, pullRequestAddress, runId as runIdOf } from 'agent-logs'
import { useState } from 'react'
import type { KeyboardEvent } from 'react'

import { Button } from '@/components/primitives/button'
import { Input, inputVariants } from '@/components/primitives/input'
import { cn } from '@/lib/utils'
import type { DeliveryRun, DeliveryView, GoalLink, GoalRecord } from '../reader/delivery-types'
import { titleOf } from './chain-list'
import { startText } from './figures'
import type { SavedLink, SavedRecord } from './goal-store'

const WHAT = [
  { value: 'worked', label: 'Someone used it and it worked' },
  { value: 'failed', label: 'Someone used it and it failed' },
  { value: 'approved', label: 'A review approved it' },
  { value: 'changes-requested', label: 'A review asked for changes' },
] as const
type What = (typeof WHAT)[number]['value']

const isUse = (what: What): what is 'worked' | 'failed' => what === 'worked' || what === 'failed'

/**
 * Runs that can have done this to the last attempt: not one that made an attempt, and in time to
 * count for the last. The reader places a use at its run's start and a review at its run's end.
 */
export function runsFor(what: What, view: DeliveryView): readonly DeliveryRun[] {
  const last = view.attempts.at(-1)
  if (last === undefined) return []
  return view.runs.filter(({ found, roles }) =>
    found.kind === 'indexed' && !roles.includes('attempt') && (isUse(what) ? found.startedAt : found.endedAt) >= last.at)
}

export function linkOf(text: string): GoalLink | null {
  const address = pullRequestAddress(text)
  if (address !== null) return { kind: 'pull-request', address }
  const commit = commitId(text)
  return commit === null ? null : { kind: 'commit', commit }
}

function savedText({ record }: SavedRecord): string {
  if (record.kind === 'attempt') return 'This run did the work'
  const what = record.kind === 'use' ? record.result : record.answer
  return WHAT.find((w) => w.value === what)?.label ?? what
}

/** Two runs can share a title, so the time it started goes first. */
const runName = (run: DeliveryRun): string =>
  `${run.found.kind === 'indexed' ? `${startText(run.found.startedAt)} · ` : ''}${titleOf(run).slice(0, 60)}`

const SELECT = cn(inputVariants({ size: 'md' }), 'w-auto max-w-[min(100%,440px)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus')

interface EventFieldsProps {
  readonly view: DeliveryView
  readonly onRecord: (record: GoalRecord) => void
}

function EventFields({ view, onRecord }: EventFieldsProps) {
  const [what, setWhat] = useState<What>('worked')
  const [by, setBy] = useState('')
  const last = view.attempts.at(-1)
  if (last === undefined) return null
  const runs = runsFor(what, view)
  // The held choice can leave the list when the kind or the index changes.
  const chosen = runs.find((r) => r.runId === by) ?? (isUse(what) ? undefined : runs[0])
  const ready = isUse(what) || chosen !== undefined

  const record = (): void => {
    if (isUse(what)) {
      onRecord({ kind: 'use', runId: chosen?.runId ?? null, at: chosen === undefined ? instant(Date.now()) : null, result: what, commit: last.commit })
    } else if (chosen !== undefined) {
      onRecord({ kind: 'review', runId: chosen.runId, at: null, answer: what })
    }
  }

  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="min-w-0 text-data text-rx-dim">
        What happened to attempt {last.number}
        <select className={cn(SELECT, 'mt-1 block')} value={what} onChange={(e) => { setWhat(WHAT.find((w) => w.value === e.target.value)?.value ?? 'worked') }}>
          {WHAT.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
        </select>
      </label>
      <label className="min-w-0 text-data text-rx-dim">
        Where
        <select className={cn(SELECT, 'mt-1 block')} value={chosen?.runId ?? ''} disabled={!ready} onChange={(e) => { setBy(e.target.value) }}>
          {isUse(what) ? <option value="">Outside any run, just now</option> : null}
          {runs.map((run) => <option key={run.runId} value={run.runId}>{runName(run)}</option>)}
          {ready ? null : <option value="">No later run is linked</option>}
        </select>
      </label>
      <Button disabled={!ready} onClick={record}>Record it</Button>
    </div>
  )
}

export interface RecordFormProps {
  readonly view: DeliveryView
  readonly runId: string
  readonly links: readonly SavedLink[]
  readonly records: readonly SavedRecord[]
  readonly uncounted: ReadonlySet<SavedRecord>
  readonly onLink: (link: GoalLink) => void
  readonly onRecord: (record: GoalRecord) => void
  readonly onRemoveLink: (link: SavedLink) => void
  readonly onRemoveRecord: (record: SavedRecord) => void
}

export function RecordForm({ view, runId, links, records, uncounted, onLink, onRecord, onRemoveLink, onRemoveRecord }: RecordFormProps) {
  const [text, setText] = useState('')
  const [invalid, setInvalid] = useState(false)

  const add = (): void => {
    const link = linkOf(text)
    setInvalid(link === null)
    if (link === null) return
    onLink(link)
    setText('')
  }

  return (
    <div className="space-y-4 px-4 pb-4">
      <EventFields view={view} onRecord={onRecord} />
      {view.attempts.length > 0 ? null : (
        <Button onClick={() => { onRecord({ kind: 'attempt', runId: runIdOf(runId), at: null }) }}>This run did the work</Button>
      )}
      <div>
        <div className="flex max-w-[560px] items-center gap-3">
          <Input
            ariaLabel="Pull request address or commit"
            placeholder="Pull request address or commit"
            value={text}
            invalid={invalid}
            {...(invalid ? { ariaDescribedBy: 'delivery-link-error' } : {})}
            onChange={(next) => { setText(next); setInvalid(false) }}
            onKeyDown={(event: KeyboardEvent) => { if (event.key === 'Enter') add() }}
          />
          <Button onClick={add}>Link it</Button>
        </div>
        {invalid ? <p id="delivery-link-error" role="alert" className="mt-1 text-data text-bad">Paste a whole pull request address, or 7 to 40 hex digits of a commit.</p> : null}
      </div>
      {links.length + records.length === 0 ? null : (
        <ul aria-label="What you recorded" className="space-y-1">
          {records.map((r) => (
            <li key={JSON.stringify(r)} className="flex flex-wrap items-center gap-3 text-data text-rx-dim">
              {savedText(r)}{uncounted.has(r) ? '. Not counted: it answers another attempt than the one it would now go to.' : ''}
              <Button size="sm" ariaLabel={`Remove: ${savedText(r)}`} onClick={() => { onRemoveRecord(r) }}>Remove</Button>
            </li>
          ))}
          {links.map((l) => {
            const name = l.link.kind === 'pull-request' ? l.link.address : l.link.kind === 'commit' ? l.link.commit : l.link.runId
            return (
              <li key={JSON.stringify(l)} className="flex flex-wrap items-center gap-3 text-data text-rx-dim [overflow-wrap:anywhere]">
                Linked {name}
                <Button size="sm" ariaLabel={`Remove the link to ${name}`} onClick={() => { onRemoveLink(l) }}>Remove</Button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
