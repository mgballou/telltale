// Share one run: what sharing does while no server is set; then the page the other person will
// see beside everything that leaves; then the link.
//
// `body` is the one copy of the data. The reader made it, the page and the fields are drawn from
// it, Raw JSON shows it, and `host.send` gets it: nothing is built again after it is shown.

import { readShareSummary } from 'run-share'
import type { ShareSummary } from 'run-share'
import { runPage } from 'run-share/page'
import { useEffect, useMemo, useState } from 'react'

import { Button } from '@/components/primitives/button'
import { Modal } from '@/components/primitives/modal'
import { Tabs } from '@/components/primitives/tabs'
import { countText } from '@/lib/time-format'

import { APP_NAME } from '../app-name'
import type { ReaderClient, RecordView } from '../reader/api'
import { CopyButton } from './copy-button'
import { LinesView } from './lines-view'
import type { ShareError, ShareHost, SharedRun } from './share-host'
import { hostOf, isOver } from './share-host'
import { bodyLines, fieldSections, sizeText } from './summary-text'
import { dateText, otherErrorText, sendErrorText } from './words'

export const WHAT_SHARING_DOES = `Sharing sends one run’s numbers, never its text, to a server you choose, and gives you a link that anyone can open until it ends. It is off until you set a server address on Sources.`

export interface ShareDialogProps {
  readonly client: ReaderClient
  readonly host: ShareHost
  readonly view: RecordView
  readonly onClose: () => void
  readonly onOpenSources: () => void
}

type Ready =
  | { readonly kind: 'loading' }
  | { readonly kind: 'off' }
  | { readonly kind: 'failed'; readonly why: string }
  | { readonly kind: 'ready'; readonly address: string; readonly body: string; readonly summary: ShareSummary; readonly earlier: SharedRun | null }

type Sending = { readonly kind: 'idle' | 'sending' } | { readonly kind: 'failed'; readonly error: ShareError } | { readonly kind: 'sent'; readonly run: SharedRun }

const IDLE: Sending = { kind: 'idle' }

async function readyOf(client: ReaderClient, host: ShareHost, view: RecordView): Promise<Ready> {
  const sharing = await host.state()
  if (!sharing.ok) return { kind: 'failed', why: otherErrorText(sharing.error, 'The server') }
  const { address, runs } = sharing.value
  if (address === null) return { kind: 'off' }
  const reply = await client.getShareSummary({ runId: view.run.id })
  if (!reply.ok) {
    return { kind: 'failed', why: reply.error.kind === 'log-file-missing' ? 'The log file of this run is gone, so there is nothing to share.' : `Could not read this run (${reply.error.kind}).` }
  }
  const { body } = reply.value
  const read = readShareSummary(JSON.parse(body))
  if (!read.ok) return { kind: 'failed', why: `This run is past what a share can hold: ${read.refusal.field} must be ${read.refusal.rule}.` }
  const now = Date.now()
  return { kind: 'ready', address, body, summary: read.summary, earlier: runs.find((run) => run.runId === view.run.id && !isOver(run, now)) ?? null }
}

/** What stays, in this run's own words, so a person sees that the share leaves them out. */
function staysOf({ run, project, turns }: RecordView): readonly (readonly [string, string])[] {
  return [
    ['Title', run.title.trim() === '' ? 'none' : run.title],
    ['Project', project.name],
    ['Source name', run.sourceLabel],
    ['Prompts and replies', `${countText(turns.length)} ${turns.length === 1 ? 'turn' : 'turns'}`],
    ['Commands, output and code', `of ${countText(run.stepCount)} ${run.stepCount === 1 ? 'step' : 'steps'}`],
    ['File paths', `${countText(run.filesTouched.length)} ${run.filesTouched.length === 1 ? 'file' : 'files'} changed`],
    ['Also', 'folder and branch names, session ids, links, and the names of MCP tools and private models'],
  ]
}

function Leaves({ body, summary }: { readonly body: string; readonly summary: ShareSummary }) {
  const [tab, setTab] = useState<'fields' | 'raw'>('fields')
  const sections = useMemo(() => fieldSections(summary), [summary])
  const lines = useMemo(() => bodyLines(body), [body])
  return (
    <section aria-labelledby="share-leaves" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 id="share-leaves" className="font-sans text-body font-semibold text-rx-fg">
          Everything that leaves <span className="font-mono text-data font-normal text-rx-dim">{sizeText(body)}</span>
        </h3>
        <div className="flex items-center gap-3">
          <Tabs variant="inline" ariaLabel="How to show the data" value={tab} onValueChange={setTab} items={[{ value: 'fields', label: 'Every field' }, { value: 'raw', label: 'Raw JSON' }]} />
          <CopyButton text={body} label="Copy JSON" />
        </div>
      </div>
      <div
        tabIndex={0}
        role="region"
        aria-label={tab === 'fields' ? 'Every field that leaves' : 'The raw JSON that leaves'}
        className="mt-2 min-h-[120px] flex-1 overflow-auto rounded-md border border-rx-border bg-rx-field p-3 font-mono text-data leading-[18px] text-rx-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus"
      >
        {tab === 'raw' ? (
          <div data-testid="share-raw"><LinesView lines={lines} wrap /></div>
        ) : (
          <div data-testid="share-fields" className="w-max min-w-full">
            {sections.map((section) => (
              <section key={section.heading} className="not-first:mt-4">
                <h4 className="font-semibold">{section.heading}</h4>
                {section.head === null ? null : <div className="whitespace-pre text-rx-dim">{section.head}</div>}
                <LinesView lines={section.lines} />
              </section>
            ))}
          </div>
        )}
      </div>
      <p className="mt-1 font-sans text-micro text-rx-dim">
        {tab === 'raw' ? 'These are the exact characters that are sent, broken into lines here to read.' : 'Times and dollars are rounded here. Raw JSON has the exact values.'}
      </p>
    </section>
  )
}

export function ShareDialog({ client, host, view, onClose, onOpenSources }: ShareDialogProps) {
  const [ready, setReady] = useState<Ready>({ kind: 'loading' })
  const [sending, setSending] = useState<Sending>(IDLE)
  const [openError, setOpenError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    void readyOf(client, host, view).then((next) => {
      if (live) setReady(next)
    }, (thrown: unknown) => {
      if (live) setReady({ kind: 'failed', why: `Could not read this run: ${String(thrown)}` })
    })
    return () => { live = false }
  }, [client, host, view])

  const summary = ready.kind === 'ready' ? ready.summary : null
  const page = useMemo(() => (summary === null ? '' : runPage({ summary, expiresAt: null, jsonUrl: null })), [summary])
  const busy = sending.kind === 'sending'
  const change = (open: boolean): void => {
    if (!open && !busy) onClose()
  }

  if (sending.kind === 'sent') {
    const { run } = sending
    return (
      <Modal
        open
        title="The run is shared"
        width="md"
        onOpenChange={change}
        footer={
          <>
            <Button onClick={() => { void host.open(run.id).then((reply) => { setOpenError(reply.ok ? null : otherErrorText(reply.error, hostOf(run.server))) }) }}>Open in browser</Button>
            <Button onClick={onOpenSources}>See shared runs</Button>
            <Button variant="ghost" onClick={onClose}>Done</Button>
          </>
        }
      >
        <div className="grid gap-3 font-sans text-body" data-testid="share-sent">
          <div className="flex items-start gap-3">
            <code data-testid="share-link" className="min-w-0 flex-1 rounded-md border border-rx-border bg-rx-input px-2.5 py-1.5 font-mono text-data [overflow-wrap:anywhere] text-rx-fg select-text">{run.url}</code>
            <CopyButton size="md" text={run.url} label="Copy link" />
          </div>
          <p className="text-rx-fg">Anyone with this link can open the run until it ends on <span data-testid="share-ends">{dateText(run.expiresAt)}</span>.</p>
          {run.canDelete ? (
            <p className="text-rx-dim">To take it back sooner, delete it under Shared runs on Sources.</p>
          ) : (
            <p className="text-warn" data-testid="share-no-key">
              {APP_NAME} cannot delete this link: it stays open until that date. The server had already received this run, and it gives the delete key only once.
            </p>
          )}
          {openError === null ? null : <p role="alert" className="text-bad">{openError}</p>}
        </div>
      </Modal>
    )
  }

  if (ready.kind !== 'ready') {
    return (
      <Modal
        open
        title={ready.kind === 'off' ? 'Sharing is off' : 'Share this run'}
        width="sm"
        onOpenChange={change}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            {ready.kind === 'off' ? <Button onClick={onOpenSources}>Open Sources</Button> : null}
          </>
        }
      >
        {ready.kind === 'off' ? (
          <p className="font-sans text-body text-rx-fg" data-testid="share-off">{WHAT_SHARING_DOES}</p>
        ) : ready.kind === 'failed' ? (
          <p role="alert" className="font-sans text-body text-bad">{ready.why}</p>
        ) : (
          <p role="status" className="font-sans text-body text-rx-dim">Reading the run…</p>
        )}
      </Modal>
    )
  }

  const { address, body, earlier } = ready
  const server = hostOf(address)
  // The same data to the same server gets the same refusal.
  const refused = sending.kind === 'failed' && (sending.error.kind === 'too-large' || sending.error.kind === 'refused')
  const send = async (): Promise<void> => {
    if (busy) return
    setSending({ kind: 'sending' })
    const reply = await host.send({ body, runId: view.run.id, title: view.run.title })
    setSending(reply.ok ? { kind: 'sent', run: reply.value } : { kind: 'failed', error: reply.error })
  }

  return (
    <Modal
      open
      title="Share this run"
      width="full"
      closeOnBackdrop={false}
      onOpenChange={change}
      footer={
        <div className="flex w-full items-center gap-4">
          <div className="min-w-0 flex-1 font-sans text-body">
            {sending.kind === 'failed' ? (
              <p role="alert" className="text-bad" data-testid="share-error">{sendErrorText(sending.error, server)}</p>
            ) : busy ? (
              <p role="status" className="text-rx-fg">Sending {sizeText(body)} to {server}…</p>
            ) : (
              <p className="text-rx-dim">Nothing has been sent yet.</p>
            )}
          </div>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button loading={busy} disabled={refused} onClick={() => void send()}>{sending.kind === 'failed' && !refused ? 'Send again' : 'Send'} to {server}</Button>
        </div>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3" data-testid="share-preview">
        <p className="font-sans text-body text-rx-fg">
          Sending puts the data below on <strong className="font-semibold">{server}</strong>. Anyone with the link can read it until it ends or you delete it.
          The server sets the end date: 30 days after you send, unless its owner changed that. You see the date once it is sent.
        </p>
        {earlier === null ? null : (
          <div className="flex items-center gap-3 font-sans text-body text-rx-dim" data-testid="share-earlier">
            <span>You shared this run on {dateText(earlier.sharedAt)}. The same data gets the same link; if the run has grown since, it gets a new one.</span>
            <CopyButton text={earlier.url} label="Copy that link" />
            <Button size="sm" onClick={onOpenSources}>See shared runs</Button>
          </div>
        )}
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] gap-5">
          <section aria-labelledby="share-page" className="flex min-h-0 flex-col">
            <h3 id="share-page" className="font-sans text-body font-semibold text-rx-fg">The page they will see</h3>
            {/* No script runs in it, and it can open and load nothing. */}
            <iframe title="The page they will see" sandbox="" srcDoc={page} data-testid="share-page-frame" className="mt-2 min-h-0 w-full flex-1 rounded-md border border-rx-border" />
          </section>
          <div className="flex min-h-0 flex-col gap-4">
            <Leaves body={body} summary={ready.summary} />
            <section aria-labelledby="share-stays" className="shrink-0" data-testid="share-stays">
              <h3 id="share-stays" className="font-sans text-body font-semibold text-rx-fg">What stays on this computer</h3>
              <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 font-sans text-body">
                {staysOf(view).map(([name, value]) => (
                  <div key={name} className="contents">
                    <dt className="text-rx-dim">{name}</dt>
                    <dd title={value} className="line-clamp-2 [overflow-wrap:anywhere] text-rx-fg">{value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          </div>
        </div>
      </div>
    </Modal>
  )
}
