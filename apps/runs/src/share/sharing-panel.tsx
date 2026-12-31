// The Sharing panel on Sources: the server's address, and every run shared from this computer.
// It asks Rust for both and connects to nothing: only Delete, and Send on a run, do.

import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/primitives/button'
import { Input } from '@/components/primitives/input'
import { Modal } from '@/components/primitives/modal'
import { UNTITLED } from '@/components/RecordHeader'

import { APP_NAME } from '../app-name'
import { CopyButton } from './copy-button'
import type { ShareHost, SharedRun, Sharing } from './share-host'
import { hostOf, isOver, nativeShareHost } from './share-host'
import { dateText, deleteErrorText, otherErrorText } from './words'

export interface SharingPanelProps {
  readonly host?: ShareHost
  /** Opened from a run's Share button: show the address field and put the cursor in it. */
  readonly focus?: boolean
  readonly clock?: () => number
}

const DAY = 86_400_000

function stateText(run: SharedRun, now: number): string {
  if (run.ended === 'deleted') return 'Deleted'
  if (run.ended === 'gone') return 'Already gone from the server'
  if (isOver(run, now)) return 'Ended'
  const days = Math.floor((run.expiresAt - now) / DAY)
  return days === 0 ? 'Open, less than a day left' : `Open, ${String(days)} ${days === 1 ? 'day' : 'days'} left`
}

const titleOf = (run: SharedRun): string => (run.title.trim() === '' ? UNTITLED : run.title)
const CELL = 'py-1.5 pr-4 align-middle'

export function SharingPanel({ host = nativeShareHost, focus = false, clock = Date.now }: SharingPanelProps) {
  const [sharing, setSharing] = useState<Sharing | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [asking, setAsking] = useState<SharedRun | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)

  const loaded = sharing !== null
  useEffect(() => {
    let live = true
    void host.state().then((reply) => {
      if (!live) return
      if (!reply.ok) {
        setError(otherErrorText(reply.error, 'The server'))
        return
      }
      setSharing(reply.value)
      setDraft(reply.value.address ?? '')
    })
    return () => { live = false }
  }, [host])
  useEffect(() => {
    if (focus && loaded) panel.current?.querySelector('input')?.focus()
  }, [focus, loaded])

  const saveAddress = async (address: string): Promise<void> => {
    if (saving) return
    setSaving(true)
    setError(null)
    const reply = await host.setAddress(address)
    setSaving(false)
    if (!reply.ok) {
      setError(otherErrorText(reply.error, 'The server'))
      return
    }
    setSharing(reply.value)
    setDraft(reply.value.address ?? '')
  }

  const remove = async (run: SharedRun): Promise<void> => {
    if (deleting) return
    setDeleting(true)
    setDeleteError(null)
    const reply = await host.delete(run.id)
    setDeleting(false)
    if (!reply.ok) {
      setDeleteError(deleteErrorText(reply.error, hostOf(run.server)))
      return
    }
    setSharing(reply.value)
    setAsking(null)
  }

  const open = async (run: SharedRun): Promise<void> => {
    const reply = await host.open(run.id)
    setListError(reply.ok ? null : otherErrorText(reply.error, hostOf(run.server)))
  }

  const now = clock()
  const address = sharing?.address ?? null
  // The open ones first, each group in the order they were shared.
  const runs = [...(sharing?.runs ?? [])].sort((a, b) => Number(isOver(a, now)) - Number(isOver(b, now)))

  return (
    <section ref={panel} aria-labelledby="sharing-panel-title" className="mt-5 max-w-[1200px] rounded-md border border-rx-border bg-rx-panel px-[18px] py-5" data-testid="sharing-panel" data-state={sharing === null ? 'loading' : address === null ? 'off' : 'on'}>
      <h2 id="sharing-panel-title" className="font-sans text-body font-semibold text-rx-fg">Sharing</h2>
      <p className="mt-1 max-w-[720px] font-sans text-body text-rx-dim">
        {address === null
          ? `Off. ${APP_NAME} sends nothing anywhere until you set a server address here and press Send on a run.`
          : `On. ${APP_NAME} sends a run to ${hostOf(address)} only when you press Send after its preview.`}
      </p>
      <div className="mt-4 grid max-w-[720px] gap-2">
        <label htmlFor="share-address" className="font-mono text-data text-rx-fg">Server address</label>
        <div className="flex items-center gap-3">
          <Input
            id="share-address"
            value={draft}
            ariaLabel="Server address"
            ariaDescribedBy="share-address-help"
            invalid={error !== null}
            disabled={sharing === null}
            onChange={(next) => {
              setDraft(next)
              setError(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void saveAddress(draft)
            }}
          />
          <Button loading={saving} disabled={sharing === null || draft.trim() === '' || draft.trim() === address} onClick={() => void saveAddress(draft)}>Save</Button>
          {address === null ? null : <Button variant="ghost" disabled={saving} onClick={() => void saveAddress('')}>Turn sharing off</Button>}
        </div>
        <p id="share-address-help" className="font-sans text-micro text-rx-dim">
          The address of a {APP_NAME} share server that you or your team runs. It starts with https://, or http:// for a server on this computer.
        </p>
        {error === null ? null : <p role="alert" className="font-sans text-body text-bad">{error}</p>}
      </div>

      <h3 className="mt-5 font-mono text-data text-rx-fg">Shared runs</h3>
      {runs.some((run) => !isOver(run, now)) ? (
        <p className="mt-1 font-sans text-body text-rx-dim">An open link stays open until it ends or you delete it, also when sharing is off.</p>
      ) : null}
      {runs.length === 0 ? (
        <p className="mt-1 font-sans text-body text-rx-dim">None yet. A run you share from its page is listed here, with its link and a way to delete it.</p>
      ) : (
        <table className="mt-1 w-full border-collapse font-sans text-body" data-testid="shared-runs">
          <thead>
            <tr className="border-b border-rx-border text-left text-micro text-rx-dim">
              {['Run', 'Server', 'Shared', 'Ends', 'State'].map((name) => <th key={name} scope="col" className="py-1 pr-4 font-normal">{name}</th>)}
              <th scope="col" className="py-1 font-normal"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => {
              const over = isOver(run, now)
              const title = titleOf(run)
              return (
                <tr key={`${run.server} ${run.id}`} className={over ? 'text-rx-dim' : 'text-rx-fg'} data-testid="shared-run" data-ended={over}>
                  <th scope="row" title={title} className={`${CELL} max-w-[320px] truncate text-left font-normal`}>{title}</th>
                  <td className={`${CELL} font-mono text-data`}>{hostOf(run.server)}</td>
                  <td className={`${CELL} whitespace-nowrap`}>{dateText(run.sharedAt)}</td>
                  <td className={`${CELL} whitespace-nowrap`}>{dateText(run.expiresAt)}</td>
                  <td className={CELL}>{stateText(run, now)}</td>
                  <td className="py-1.5">
                    {over ? null : (
                      <div className="flex justify-end gap-2">
                        <Button size="sm" ariaLabel={`Open ${title} in the browser`} onClick={() => void open(run)}>Open</Button>
                        <CopyButton text={run.url} label="Copy link" ariaLabel={`Copy the link to ${title}`} />
                        {run.canDelete ? (
                          <Button size="sm" variant="danger" ariaLabel={`Delete ${title} from the server`} onClick={() => { setDeleteError(null); setAsking(run) }}>Delete</Button>
                        ) : (
                          <span className="self-center text-micro text-rx-dim">No delete key here</span>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {listError === null ? null : <p role="alert" className="mt-2 font-sans text-body text-bad">{listError}</p>}

      <Modal
        open={asking !== null}
        title="Delete this shared run?"
        description="The link stops working at once, for everyone who has it. The run and its log stay on this computer."
        width="sm"
        onOpenChange={(isOpen) => { if (!isOpen && !deleting) setAsking(null) }}
        footer={
          <>
            <Button variant="ghost" disabled={deleting} onClick={() => { setAsking(null) }}>Cancel</Button>
            <Button variant="danger" loading={deleting} onClick={() => { if (asking !== null) void remove(asking) }}>Delete from {asking === null ? 'the server' : hostOf(asking.server)}</Button>
          </>
        }
      >
        <p className="font-sans text-body text-rx-fg">{asking === null ? '' : titleOf(asking)}</p>
        {deleteError === null ? null : <p role="alert" className="mt-2 font-sans text-body text-bad">{deleteError}</p>}
      </Modal>
    </section>
  )
}
