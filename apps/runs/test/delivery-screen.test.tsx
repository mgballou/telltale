// @vitest-environment jsdom
// The delivery screen in the whole app, over the real reader and the three made-up goals.

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { instant } from 'agent-logs'
import type { RunId } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { chainOf, missingText } from '../src/delivery/chain'
import { totalsText } from '../src/delivery/figures'
import { linksNaming, NOTHING_SAVED, readSaved, recordsFor, STORE_KEY } from '../src/delivery/goal-store'
import type { SavedRecord } from '../src/delivery/goal-store'
import { linkOf, runsFor } from '../src/delivery/record-form'
import type { DeliveryView } from '../src/reader/delivery-types'
import { hashOf, parseHash } from '../src/routes'
import { app, closeApps } from './delivery-app'
import type { MadeLog } from './delivery-fixtures'
import { CORRECTED, EXPORT_PR, REFUSED, UNKNOWN } from './delivery-fixtures'

/** Node may define its own `localStorage`, so the tests bring a plain one. */
let store: Map<string, string>
let full: boolean
beforeEach(() => {
  store = new Map()
  full = false
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error('quota')
      store.set(key, value)
    },
  })
  // jsdom has a `Uint8Array` of its own, and a message brings Node's: the bridge refuses the bytes.
  vi.stubGlobal('Uint8Array', structuredClone(new Uint8Array(0)).constructor)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
})
afterEach(() => {
  cleanup()
  closeApps()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function open(logs: readonly MadeLog[], runId: RunId, at: 'delivery' | 'record' = 'delivery') {
  const reader = await app(logs)
  window.history.replaceState(null, '', hashOf({ screen: at, runId }))
  const show = () => render(<App reader={{ client: reader.client, onNote: () => () => undefined }} />)
  return { ...reader, show, page: show(), user: userEvent.setup() }
}

const answer = (text: string) => screen.findByRole('heading', { level: 1, name: text })
const next = (): string | null => screen.getByTestId('delivery-next').textContent
const steps = () => screen.getAllByTestId('delivery-step')
const figure = (label: string): string => screen.getAllByTestId('delivery-figure').find((f) => f.dataset['label'] === label)?.textContent ?? ''

describe('the three made-up goals on the page', () => {
  it('says a refused change did not ship, marks the broken handoff and opens the run behind it', async () => {
    const { user } = await open(REFUSED.logs, REFUSED.writer, 'record')
    await user.click(await screen.findByRole('button', { name: 'Did it ship?' }))
    await answer('Not shipped')
    expect(screen.getByTestId('delivery-why').textContent).toContain('asked for changes to attempt 1')
    expect(next()).toContain('Correct attempt 1')
    expect(steps().map((s) => s.textContent)).toEqual([expect.stringContaining('Attempt 1: Handed over 1a2b3c4'), expect.stringContaining('Review: Asked for changes')])
    const broken = screen.getByTestId('delivery-broken')
    expect(broken.textContent).toContain('First broken handoff')
    expect(broken.textContent).toContain('No correction followed the review')
    expect(figure('Est. $ for each delivery')).toMatch(/Undefined.*No delivery is verified/)
    expect(figure('Est. $ for each delivery')).not.toContain('$0')
    expect(figure('Tokens')).toContain('750')

    // By keyboard alone: into the refusal, and back with Escape, then to the run it started from.
    within(broken).getByRole('button').focus()
    await user.keyboard('{Enter}')
    await screen.findByTestId('screen-record')
    expect(window.location.hash).toBe(hashOf({ screen: 'record', runId: REFUSED.refuser }))
    expect(screen.getByTestId('topbar-breadcrumb').textContent).toContain('Did it ship?')
    await user.keyboard('{Escape}')
    await answer('Not shipped')
    await user.keyboard('{Escape}')
    await screen.findByTestId('screen-record')
    expect(window.location.hash).toBe(hashOf({ screen: 'record', runId: REFUSED.writer }))
  })

  it('goes from refused to fixed to shipped, keeps the record, and takes it back', async () => {
    const opened = await open(REFUSED.logs, REFUSED.writer)
    const { user, page, show } = opened
    await answer('Not shipped')
    await act(() => opened.add(CORRECTED.logs))

    // The fix alone does not ship: nobody is known to have used it.
    await answer('Unknown')
    expect(screen.getByTestId('delivery-broken').textContent).toContain('First unproven handoff')
    expect(screen.getByTestId('delivery-others').textContent).toContain('no total counts it')
    await user.selectOptions(screen.getByLabelText('Where'), CORRECTED.checker)
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    expect(screen.queryByTestId('delivery-broken')).toBeNull()
    expect(steps()).toHaveLength(4)
    expect(figure('Retries')).toContain('1')
    // The fix logged no usage: the sums stay partial, and say so.
    expect(figure('Tokens')).toMatch(/1\.2K\+3 of 4 runs measured in full: no token usage/)
    expect(figure('Est. $')).toMatch(/\+4 runs.*1 unpriced/)

    // Every run of the goal reads the same, the one that tried it too.
    page.unmount()
    for (const runId of [CORRECTED.fixer, CORRECTED.checker, REFUSED.refuser]) {
      window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId }))
      const again = show()
      await answer('Shipped')
      again.unmount()
    }
    window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId: REFUSED.writer }))
    show()
    await answer('Shipped')
    await user.click(screen.getByText('Record what the logs do not show'))
    await user.click(screen.getByRole('button', { name: 'Remove: Someone used it and it worked' }))
    await answer('Unknown')
  })

  it('keeps missing usage and a merge unknown, with the reason and no zero', async () => {
    await open(UNKNOWN.logs, UNKNOWN.unmetered)
    await answer('Unknown')
    expect(screen.getByTestId('delivery-why').textContent).toContain('It was merged, which is not a use')
    expect(figure('Est. $')).toMatch(/Unknown.*no token usage/)
    expect(figure('Tokens')).toMatch(/Unknown.*no token usage/)
    expect(figure('Est. $ for each delivery')).toContain('Undefined')
    expect(screen.getByTestId('screen-delivery').textContent).not.toMatch(/\$0|(^|\D)0 tok/)
  })

  it('asks for the missing link, refuses a branch name, and takes a commit', async () => {
    const { user } = await open([...UNKNOWN.logs, ...REFUSED.logs], UNKNOWN.unlinked)
    await answer('Unknown')
    expect(screen.getByTestId('delivery-broken').textContent).toContain('A link is missing')
    expect(screen.queryAllByTestId('delivery-step')).toEqual([])
    const field = screen.getByLabelText('Pull request address or commit')
    await user.type(field, 'export{Enter}')
    expect(screen.getByRole('alert').textContent).toContain('7 to 40 hex digits')
    await user.clear(field)
    await user.type(field, '9c8b7a6{Enter}')
    await waitFor(() => { expect(steps()).toHaveLength(2) })
    await user.click(screen.getByRole('button', { name: 'Remove the link to 9c8b7a6' }))
    await waitFor(() => { expect(screen.queryAllByTestId('delivery-step')).toEqual([]) })
    await user.click(screen.getByRole('button', { name: 'This run did the work' }))
    await waitFor(() => { expect(steps()).toHaveLength(1) })
  })

  it.each([
    ['9c8b7a6', true],
    [EXPORT_PR, true],
    ['9c8b7a6', false],
  ] as const)('does not transfer an unlinked use to %s (remove the attempt: %s)', async (link, removeAttempt) => {
    const { page, show, user } = await open(UNKNOWN.logs, UNKNOWN.unlinked)
    await answer('Unknown')
    await user.click(screen.getByRole('button', { name: 'This run did the work' }))
    await user.click(await screen.findByRole('button', { name: 'Record it' }))
    await answer('Shipped')

    page.unmount()
    show()
    await answer('Shipped')
    await user.click(screen.getByText('Record what the logs do not show'))

    if (removeAttempt) {
      await user.click(screen.getByRole('button', { name: 'Remove: This run did the work' }))
      await answer('Unknown')
    }
    await user.type(screen.getByLabelText('Pull request address or commit'), link + '{Enter}')
    await waitFor(() => { expect(steps().map((step) => step.textContent)).toEqual([
      expect.stringContaining('Attempt 1: Handed over 9c8b7a6'),
      expect.stringContaining('Merge'),
    ]) })
    await answer('Unknown')
    expect(screen.getByTestId('delivery-why').textContent).toContain('It was merged, which is not a use')

    await user.click(screen.getByRole('button', { name: 'Remove the link to ' + link }))
    if (removeAttempt) {
      await user.click(await screen.findByRole('button', { name: 'This run did the work' }))
      await waitFor(() => { expect(steps()).toHaveLength(1) })
      await answer('Unknown')
    } else {
      await answer('Shipped')
    }
  })

  it('shows the manually linked correction and use from both sides of the goal', async () => {
    const disconnected = CORRECTED.logs.map((log) => ({ ...log, text: log.text.replace('1a2b3c4..5d6e7f8', 'ad12345..5d6e7f8') }))
    const { page, show, user } = await open([...REFUSED.logs, ...disconnected], REFUSED.writer)
    await answer('Not shipped')
    await user.click(screen.getByText('Record what the logs do not show'))
    await user.type(screen.getByLabelText('Pull request address or commit'), '5d6e7f8{Enter}')
    await answer('Unknown')
    await user.selectOptions(screen.getByLabelText('Where'), CORRECTED.checker)
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    const chain = steps().map((step) => step.textContent)
    expect(chain).toHaveLength(4)
    expect(chain[2]).toContain('Attempt 2: Handed over 5d6e7f8')
    page.unmount()

    for (const runId of [REFUSED.refuser, CORRECTED.fixer, CORRECTED.checker]) {
      window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId }))
      const other = show()
      await answer('Shipped')
      expect(steps().map((step) => step.textContent)).toEqual(chain)
      other.unmount()
    }

    window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId: REFUSED.refuser }))
    const reviewer = show()
    await answer('Shipped')
    await user.click(screen.getByText('Record what the logs do not show'))
    await user.click(screen.getByRole('button', { name: 'Remove the link to 5d6e7f8' }))
    await answer('Not shipped')
    expect(steps()).toHaveLength(2)
    reviewer.unmount()

    window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId: CORRECTED.checker }))
    show()
    await answer('Shipped')
    expect(steps().map((step) => step.textContent)).toEqual([
      expect.stringContaining('Attempt 1: Handed over 5d6e7f8'),
      expect.stringContaining('Use'),
    ])
  })

  it('says when the window cannot store a record', async () => {
    const { user } = await open(UNKNOWN.logs, UNKNOWN.unmetered)
    await answer('Unknown')
    full = true
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    // The form the person is in stays open, with the keyboard where it was.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Record it' }))
    expect(document.activeElement?.closest('details')?.open).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('could not store')
  })

  it('says a run is not found', async () => {
    await open([], REFUSED.writer)
    expect((await screen.findByRole('alert')).textContent).toContain('Run not found')
    expect(parseHash(hashOf({ screen: 'delivery', runId: 'a/b c' }))).toEqual({ screen: 'delivery', runId: 'a/b c' })
  })
})

describe('what a person recorded', () => {
  const P1 = 'https://github.com/example-org/example-app/pull/1'
  const P2 = 'https://github.com/example-org/example-app/pull/2'
  const use = (pullRequests: readonly string[], commits: readonly string[] = []): SavedRecord => ({
    openedFrom: 'claude_code:run', pullRequests, commits, record: { kind: 'use', runId: CORRECTED.checker, at: instant(5), result: 'worked', commit: null },
  })
  const saved = (...records: readonly SavedRecord[]) => ({ links: [], records })

  it('stays with its goal: another pull request opened from the same run does not get it', () => {
    expect(recordsFor(saved(use([P1])), 'claude_code:run', { pullRequests: [P2], commits: ['bbbbbbb'] })).toEqual([])
    expect(recordsFor(saved(use([P1])), 'claude_code:other', { pullRequests: [P1], commits: [] })).toHaveLength(1)
    expect(recordsFor(saved(use([], ['aaaaaaa'])), 'claude_code:other', { pullRequests: [], commits: ['aaaaaaa1234'] })).toHaveLength(1)
    expect(recordsFor(saved(use([])), 'claude_code:other', { pullRequests: [], commits: [] })).toEqual([])
  })

  it('does not choose between two goals one run tried', () => {
    expect(linksNaming(saved(use([P1])), CORRECTED.checker)).toEqual([{ kind: 'pull-request', address: P1 }])
    expect(linksNaming(saved(use([P1]), use([P2])), CORRECTED.checker)).toEqual([])
  })

  it('reads back what it wrote, and drops only what is broken', () => {
    const good = use([P1])
    const link = { openedFrom: 'claude_code:run', link: { kind: 'commit', commit: 'aaaaaaa' } }
    expect(readSaved(JSON.stringify({ links: [link, { openedFrom: 'x', link: { kind: 'commit', commit: 'main' } }], records: [good, { ...good, record: { kind: 'use' } }, 7] })))
      .toEqual({ links: [link], records: [good] })
    for (const text of [null, '{', '[]', '{"links":3}']) expect(readSaved(text)).toEqual(NOTHING_SAVED)
    expect(STORE_KEY).toBe('telltale:goals')
  })

  it('takes an address or a commit as a link, and nothing else', () => {
    expect(linkOf(`${P1}/files`)).toEqual({ kind: 'pull-request', address: P1 })
    expect(linkOf(' AAAAAAA ')).toEqual({ kind: 'commit', commit: 'aaaaaaa' })
    expect(linkOf('retry')).toBeNull()
  })
})

describe('the words for each fact', () => {
  async function shipped(): Promise<DeliveryView> {
    const reader = await app([...REFUSED.logs, ...CORRECTED.logs])
    return reader.ask(CORRECTED.goal)
  }

  it('never shows an approval by the maker, or one nobody saw sent, as a good sign', async () => {
    const view = await shipped()
    const [first] = view.attempts
    if (first === undefined) throw new Error('no attempt')
    const review = { runId: REFUSED.writer, at: first.at, answer: 'approved', confirmed: true, source: 'log', separate: true } as const
    const of = (more: object) => chainOf({ ...view, attempts: [{ ...first, reviews: [{ ...review, ...more }] }] })[1]
    expect(of({})).toMatchObject({ tone: 'good' })
    expect(of({ separate: false })).toMatchObject({ tone: 'unsure', notes: [expect.stringContaining('does not count')] })
    expect(of({ confirmed: false })).toMatchObject({ tone: 'unsure' })
    expect(of({ answer: 'commented' })).toMatchObject({ tone: 'plain' })
  })

  it('puts a merge in its place in time, as a fact that is not a use', async () => {
    const view = await shipped()
    const at = view.attempts[1]?.at ?? instant(0)
    const chain = chainOf({ ...view, merges: [{ pullRequest: 'p', runId: CORRECTED.fixer, at: instant(at + 1), confirmed: true }] })
    expect(chain.map((s) => s.label)).toEqual(['Attempt 1', 'Review', 'Attempt 2', 'Merge', 'Use'])
    expect(chain[3]).toMatchObject({ tone: 'plain', notes: ['a merge is not a use'], waited: 1 })
  })

  it('offers only runs that could have used or reviewed the last attempt', async () => {
    const view = await shipped()
    expect(runsFor('worked', view).map((r) => r.runId)).toEqual([CORRECTED.checker])
    expect(runsFor('approved', view).map((r) => r.runId)).toEqual([CORRECTED.checker])
    expect(runsFor('worked', { ...view, attempts: [] })).toEqual([])
  })

  it('names what is missing, and an unknown figure by its reason', async () => {
    expect(missingText({ step: 'use', state: 'broken', attempt: 1, runId: null, why: '' })).toBe('No fix followed the failed use')
    const { totals } = await shipped()
    const none = { kind: 'unmeasured', why: 'made-up reason' } as const
    expect(totalsText({ ...totals, retries: none, elapsed: none, waitedOnYou: none }).filter((f) => f.value === 'Unknown').map((f) => f.note)).toEqual(['made-up reason', 'made-up reason', 'made-up reason'])
  })
})
