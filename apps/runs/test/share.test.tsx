// @vitest-environment jsdom
// Sharing a run, from the button to the body a server receives. The run is made up, with secrets
// planted in every text field. The reader's reply is the reader's own code, and the server is a
// real HTTP server. Rust's part is `src-tauri/src/share/tests.rs`; `app-check share` joins all of it.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { canonicalOf, readShareSummary, shareSummaryOf } from 'run-share'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { madeUpRun, plantedRun, SECRETS } from '../../../packages/run-share/test/made-up-run.js'
import type { ReaderClient, RecordView } from '../src/reader/api'
import { recordViewOf, rowsOf } from '../src/reader/record-view'
import { RecordScreen } from '../src/routes/record-screen'
import { WHAT_SHARING_DOES } from '../src/share/share-dialog'
import type { RunToSend, ShareError, ShareHost, SharedRun, Sharing } from '../src/share/share-host'
import { shareErrorOf } from '../src/share/share-host'
import { SharingPanel } from '../src/share/sharing-panel'
import { bodyLines, fieldSections } from '../src/share/summary-text'
import { deleteErrorText, sendErrorText } from '../src/share/words'

const NOW = Date.now()
const DAY = 86_400_000
const LINK = 'https://runs.example.com/r/AAAAAAAAAAAAAAAAAAAAAA'
const shared = (over: Partial<SharedRun> = {}): SharedRun => ({
  id: 'AAAAAAAAAAAAAAAAAAAAAA', server: 'https://runs.example.com', url: LINK, runId: 'r', title: 'Add retry to the upload step',
  sharedAt: NOW, expiresAt: NOW + 30 * DAY + 60_000, ended: null, canDelete: true, ...over,
})

function fakeHost(over: Partial<ShareHost> & { readonly sharing?: Sharing } = {}): ShareHost & { readonly sent: RunToSend[] } {
  const sent: RunToSend[] = []
  let sharing: Sharing = over.sharing ?? { address: 'https://runs.example.com', runs: [] }
  return {
    sent,
    state: () => Promise.resolve({ ok: true, value: sharing }),
    setAddress: (address) => {
      sharing = { ...sharing, address: address === '' ? null : address }
      return Promise.resolve({ ok: true, value: sharing })
    },
    send: (run) => {
      sent.push(run)
      return Promise.resolve({ ok: true, value: shared() })
    },
    delete: (id) => {
      sharing = { ...sharing, runs: sharing.runs.map((run) => (run.id === id ? { ...run, ended: 'deleted', canDelete: false } : run)) }
      return Promise.resolve({ ok: true, value: sharing })
    },
    open: () => Promise.resolve({ ok: true, value: null }),
    ...over,
  }
}

const failing = (error: ShareError) => () => Promise.resolve({ ok: false, error } as const)

/** The record page over one run, with the reader's own view and summary of it. */
function page(host: ShareHost, record = plantedRun().record) {
  const project = { id: record.run.projectId, name: `PLANTED project ${SECRETS.join(' ')}`, repoRoot: null } as unknown as RecordView['project']
  const view = recordViewOf(record, project, rowsOf(record), 'stamp')
  const meta = { indexVersion: 1, scanning: false, elapsed: 1 }
  const client = {
    getRecordView: () => Promise.resolve({ ok: true, value: view, meta }),
    getShareSummary: () => Promise.resolve({ ok: true, value: { body: canonicalOf(shareSummaryOf(record)) }, meta }),
    getStepDetail: () => Promise.resolve({ ok: false, error: { kind: 'cancelled' } }),
    getRecordSteps: () => Promise.resolve({ ok: false, error: { kind: 'cancelled' } }),
    subscribe: () => () => undefined,
  } as unknown as ReaderClient
  const onSharing = vi.fn()
  render(<RecordScreen client={client} runId={record.run.id} onCrumbs={() => undefined} onSharing={onSharing} shareHost={host} />)
  return { onSharing, body: canonicalOf(shareSummaryOf(record)) }
}

const press = async (name: string | RegExp): Promise<void> => {
  await userEvent.click(await screen.findByRole('button', { name }))
}

beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null) })
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('from the Share button to the server', () => {
  it('sends the bytes it showed, and none of the planted secrets', async () => {
    const got: { body: Buffer; headers: string }[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        got.push({ body: Buffer.concat(chunks), headers: request.rawHeaders.join('\n') })
        response.writeHead(201).end()
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/runs`
    const { record, fields } = plantedRun()
    expect(fields.size).toBeGreaterThan(20)
    page(fakeHost({
      // Rust's own rule: the body as it was given, and nothing else.
      send: async ({ body }) => {
        await fetch(url, { method: 'POST', body })
        return { ok: true, value: shared() }
      },
    }), record)

    await press('Share')
    await userEvent.click(await screen.findByRole('tab', { name: 'Raw JSON' }))
    const seen = screen.getByTestId('share-raw').textContent
    expect(got).toHaveLength(0)
    await press('Send to runs.example.com')
    await screen.findByTestId('share-sent')
    server.close()

    expect(got).toHaveLength(1)
    const sent = got[0]?.body.toString('utf8') ?? ''
    expect(Buffer.from(seen, 'utf8').equals(got[0]?.body ?? Buffer.alloc(0))).toBe(true)
    expect(readShareSummary(JSON.parse(sent)).ok).toBe(true)
    for (const secret of ['PLANTED', ...SECRETS, 'harbor']) {
      expect(sent, secret).not.toContain(secret)
      expect(got[0]?.headers, secret).not.toContain(secret)
    }
  })

  it('draws the other person’s page and every field from that same data, with no secret in either', async () => {
    const { body } = page(fakeHost())
    await press('Share')
    const frame = await screen.findByTitle<HTMLIFrameElement>('The page they will see')
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(frame.srcdoc).toContain('Claude Code ran for')
    expect(frame.srcdoc).toContain('This link ends on a date the server sets')
    const fields = screen.getByTestId('share-fields').textContent
    for (const secret of ['PLANTED', ...SECRETS, 'harbor']) {
      expect(frame.srcdoc, secret).not.toContain(secret)
      expect(fields, secret).not.toContain(secret)
    }
    const { steps } = JSON.parse(body) as { steps: unknown[] }
    expect(fields).toContain(`Steps (${String(steps.length)})`)
    // What stays is named in the run's own words, on this screen only.
    expect(screen.getByTestId('share-stays').textContent).toContain('PLANTED run title')
  })

  it('with no server set, says what sharing does in two sentences, and sends the person to Sources', async () => {
    const host = fakeHost({ sharing: { address: null, runs: [] } })
    const { onSharing } = page(host)
    await press('Share')
    expect((await screen.findByTestId('share-off')).textContent).toBe(WHAT_SHARING_DOES)
    expect(WHAT_SHARING_DOES.match(/\.(\s|$)/g)).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull()
    await press('Open Sources')
    expect(onSharing).toHaveBeenCalledOnce()
    expect(host.sent).toHaveLength(0)
  })

  it('shows progress, takes one press at a time, then gives the link and its end date', async () => {
    let finish: () => void = () => undefined
    const calls: RunToSend[] = []
    page(fakeHost({
      send: (run) => {
        calls.push(run)
        return new Promise((resolve) => { finish = () => { resolve({ ok: true, value: shared() }) } })
      },
    }))
    await press('Share')
    await press('Send to runs.example.com')
    expect(screen.getByText(/^Sending .* KB to runs\.example\.com…$/)).toBeDefined()
    expect(screen.getByRole('button', { name: 'Send to runs.example.com' }).getAttribute('aria-disabled')).toBe('true')
    act(() => { finish() })
    expect((await screen.findByTestId('share-link')).textContent).toBe(LINK)
    expect(screen.getByTestId('share-ends').textContent).toMatch(/^\w{3} \d+, \d{4}, \d\d:\d\d$/)
    expect(calls).toHaveLength(1)
  })

  it('after a failure keeps the preview, says why, and sends the same bytes again', async () => {
    const calls: string[] = []
    page(fakeHost({
      send: ({ body }) => {
        calls.push(body)
        return Promise.resolve(calls.length === 1 ? { ok: false, error: { kind: 'no-connection' } } : { ok: true, value: shared() })
      },
    }))
    await press('Share')
    await press('Send to runs.example.com')
    expect((await screen.findByTestId('share-error')).textContent).toBe(sendErrorText({ kind: 'no-connection' }, 'runs.example.com'))
    expect(screen.getByTestId('share-preview')).toBeDefined()
    await press('Send again to runs.example.com')
    await screen.findByTestId('share-sent')
    expect(calls[1]).toBe(calls[0])
  })

  it('offers no second Send for a refusal that would come again', async () => {
    page(fakeHost({ send: failing({ kind: 'too-large' }) }))
    await press('Share')
    expect((await screen.findByTestId('share-preview')).textContent).toContain('The server sets the end date')
    await press('Send to runs.example.com')
    expect((await screen.findByTestId('share-error')).textContent).toContain('too large')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send to runs.example.com' }).disabled).toBe(true)
  })

  it('says so when no key came back, and points to a link the run already has', async () => {
    page(fakeHost({
      sharing: { address: 'https://runs.example.com', runs: [shared({ runId: madeUpRun().run.id })] },
      send: () => Promise.resolve({ ok: true, value: shared({ canDelete: false }) }),
    }), madeUpRun())
    await press('Share')
    expect((await screen.findByTestId('share-earlier')).textContent).toContain('You shared this run on')
    await press('Send to runs.example.com')
    expect((await screen.findByTestId('share-sent')).textContent).toContain('cannot delete this link')
  })
})

describe('the words of a failure', () => {
  const errors: readonly ShareError[] = [
    { kind: 'no-connection' }, { kind: 'no-answer' }, { kind: 'too-large' }, { kind: 'refused', field: 'steps[3].tool', rule: 'a name on the shared list' },
    { kind: 'not-telltale', status: 404 }, { kind: 'redirected', to: 'elsewhere.example.com' }, { kind: 'server-failed', status: 500 }, { kind: 'too-many', minutes: 1 },
    { kind: 'not-saved', why: 'disk full', link: null }, { kind: 'not-saved', why: 'disk full', link: LINK }, { kind: 'unreadable', why: 'line 1, column 2' },
    { kind: 'no-key' }, { kind: 'no-address' }, { kind: 'bad-address' }, { kind: 'unknown' }, { kind: 'internal', why: 'x' },
  ]
  it('differ for each kind, and read back from what Rust sends', () => {
    const said = errors.map((error) => sendErrorText(error, 'h.example.com'))
    expect(new Set(said).size).toBe(errors.length)
    for (const error of errors) expect(shareErrorOf(JSON.parse(JSON.stringify(error)))).toEqual(error)
    expect(shareErrorOf('no such command')).toEqual({ kind: 'internal', why: 'no such command' })
    expect(deleteErrorText({ kind: 'no-connection' }, 'h')).toContain('still there')
  })
})

describe('the readable fields', () => {
  it('hold one line for every item, and the raw lines join to the body', () => {
    const summary = shareSummaryOf(madeUpRun())
    const [, lanes, steps, waits, gaps] = fieldSections(summary)
    expect(lanes?.lines).toHaveLength(summary.lanes.length)
    for (const line of lanes?.lines ?? []) expect(line).toMatch(/\n +(\d.* cache write|not in the log)$/)
    expect(steps?.lines).toHaveLength(summary.steps.length)
    expect(waits?.lines).toHaveLength(summary.waits.length)
    expect(gaps?.lines).toHaveLength(summary.idleGaps.length)
    expect(steps?.head).toMatch(/# +tool +kind +by +starts at +took +failed/)
    const body = canonicalOf(summary)
    expect(bodyLines(body).length).toBeGreaterThan(summary.steps.length)
    expect(bodyLines(body).join('')).toBe(body)
  })
})

describe('the Sharing panel', () => {
  const list = [
    shared({ id: 'gone', title: 'Gone run', ended: 'gone', canDelete: false }),
    shared({ id: 'old', title: 'Old run', expiresAt: NOW - DAY }),
    shared({ id: 'open', title: 'Open run' }),
    shared({ id: 'nokey', title: 'Keyless run', canDelete: false }),
  ]
  const rowOf = async (title: string): Promise<HTMLElement> => (await screen.findByRole('rowheader', { name: title })).closest('tr') as HTMLElement

  it('is off, with an empty address field, until a person types one', async () => {
    const host = fakeHost({ sharing: { address: null, runs: [] } })
    render(<SharingPanel host={host} focus />)
    const field = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Server address' })
    await waitFor(() => { expect(document.activeElement).toBe(field) })
    expect([field.value, field.placeholder]).toEqual(['', ''])
    expect(screen.getByTestId('sharing-panel').dataset['state']).toBe('off')
    await userEvent.type(field, 'https://runs.example.com{Enter}')
    await waitFor(() => { expect(screen.getByTestId('sharing-panel').dataset['state']).toBe('on') })
    await press('Turn sharing off')
    await waitFor(() => { expect(screen.getByTestId('sharing-panel').dataset['state']).toBe('off') })
    expect(field.value).toBe('')
  })

  it('says why it refused an address', async () => {
    render(<SharingPanel host={fakeHost({ sharing: { address: null, runs: [] }, setAddress: failing({ kind: 'bad-address' }) })} />)
    await userEvent.type(await screen.findByRole('textbox', { name: 'Server address' }), 'http://runs.example.com')
    await press('Save')
    expect((await screen.findByRole('alert')).textContent).toContain('https://')
  })

  it('says which runs are over, and offers a link and a delete only where they work', async () => {
    render(<SharingPanel host={fakeHost({ sharing: { address: null, runs: list } })} />)
    expect((await rowOf('Gone run')).textContent).toContain('Already gone from the server')
    expect((await rowOf('Old run')).textContent).toContain('Ended')
    expect(within(await rowOf('Old run')).queryAllByRole('button')).toHaveLength(0)
    expect((await rowOf('Open run')).textContent).toContain('Open, 30 days left')
    expect(within(await rowOf('Open run')).getAllByRole('button')).toHaveLength(3)
    expect((await rowOf('Keyless run')).textContent).toContain('No delete key here')
    expect(screen.getAllByTestId('shared-run').map((row) => row.dataset['ended'])).toEqual(['false', 'false', 'true', 'true'])
  })

  it('deletes after asking, and says when the server could not be reached', async () => {
    let tries = 0
    const host = fakeHost({ sharing: { address: null, runs: list } })
    render(<SharingPanel host={{ ...host, delete: (id) => ((tries += 1) === 1 ? failing({ kind: 'no-connection' })() : host.delete(id)) }} />)
    await press('Delete Open run from the server')
    await press('Delete from runs.example.com')
    expect((await screen.findByRole('alert')).textContent).toContain('still there')
    await press('Delete from runs.example.com')
    await waitFor(async () => { expect((await rowOf('Open run')).textContent).toContain('Deleted') })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
