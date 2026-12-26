// @vitest-environment jsdom
// The delivery screen in the whole app, over the real reader and the three made-up goals.

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { instant, runId } from 'agent-logs'
import type { RunId } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { chainOf, missingText } from '../src/delivery/chain'
import { totalsText } from '../src/delivery/figures'
import { answersFor, commitsNaming, misplacedIn, NOTHING_SAVED, readSaved, STORE_KEY } from '../src/delivery/goal-store'
import type { SavedAnswer } from '../src/delivery/goal-store'
import { linkOf, runsFor } from '../src/delivery/record-form'
import type { DeliveryView } from '../src/reader/delivery-types'
import { hashOf, parseHash } from '../src/routes'
import { app, closeApps } from './delivery-app'
import type { MadeLog } from './delivery-fixtures'
import { CORRECTED, EXPORT_PR, proposedFix, REFUSED, RETRY_PR, UNKNOWN } from './delivery-fixtures'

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

  it('keeps the project a run was opened from through "Did it ship?" and back', async () => {
    // The last step lands on Project, which draws a galaxy.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ setTransform: vi.fn() } as unknown as CanvasRenderingContext2D)
    const { user } = await open(REFUSED.logs, REFUSED.writer, 'record')
    act(() => {
      window.history.replaceState({ returnProjectId: 'p-1' }, '', window.location.hash)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await user.click(await screen.findByRole('button', { name: 'Did it ship?' }))
    await screen.findByTestId('screen-delivery')
    await user.keyboard('{Escape}')
    await screen.findByTestId('screen-record')
    await user.keyboard('{Escape}')
    expect(window.location.hash).toBe(hashOf({ screen: 'project', projectId: 'p-1' }))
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
    expect(screen.getByTestId('delivery-no-answer').textContent).toContain('No log shows an attempt yet')
    expect(screen.queryByRole('button', { name: 'Record it' })).toBeNull()
  })

  it('counts a use again when the commit it was given for is linked again, and not for another', async () => {
    const { user } = await open([...UNKNOWN.logs, ...CORRECTED.logs], UNKNOWN.unlinked)
    await answer('Unknown')
    await link(user, '9c8b7a6')
    await user.click(await screen.findByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    await user.click(screen.getByRole('button', { name: 'Remove the link to 9c8b7a6' }))
    await waitFor(() => { expect(screen.queryAllByTestId('delivery-step')).toEqual([]) })
    await link(user, '5d6e7f8')
    await waitFor(() => { expect(steps()).toHaveLength(1) })
    await answer('Unknown')
    await user.click(screen.getByRole('button', { name: 'Remove the link to 5d6e7f8' }))
    await waitFor(() => { expect(screen.queryAllByTestId('delivery-step')).toEqual([]) })
    await link(user, '9c8b7a6')
    await answer('Shipped')
  })

  it.each(['abcdef1', 'https://github.com/example-org/example-app/pull/61'])('is not sure while no log shows any work for the linked %s', async (text) => {
    const { user } = await open(UNKNOWN.logs, UNKNOWN.unmetered)
    await answer('Unknown')
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    await link(user, text)
    await answer('Unknown')
    expect(screen.getByTestId('delivery-why').textContent).toContain(`No log shows any work for the linked ${text}`)
    expect(figure('Est. $ for each delivery')).toContain('Undefined')
    expect(figure('Waiting since the last handoff')).toContain('Unknown')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${text}` }))
    await answer('Shipped')
  })

  const OTHER_PR = 'https://github.com/example-org/example-app/pull/61'
  const stepTexts = (): string => steps().map((step) => step.textContent).join('\n')

  it.each([
    ['an approval', (log: MadeLog) => edited(log, '--request-changes', '--approve')],
    ['a refusal and a later approval', (log: MadeLog) => edited(log, `gh pr review ${OTHER_PR} --request-changes`, `gh pr review ${OTHER_PR} -r; gh pr review ${OTHER_PR} --approve`)],
  ])('neither ships nor approves an attempt while the logs show only %s of the linked pull request', async (_name, reviewed) => {
    const { user } = await open([writerLog, reviewed(edited(refuserLog, RETRY_PR, OTHER_PR))], REFUSED.writer)
    await answer('Unknown')
    // Before anyone used it, the approval already counts for nothing here.
    await link(user, OTHER_PR)
    await waitFor(() => { expect(screen.getByTestId('delivery-why').textContent).toContain(`No log shows any work for the linked ${OTHER_PR}`) })
    expect(stepTexts()).not.toContain('Approved')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${OTHER_PR}` }))
    await waitFor(() => { expect(screen.getByTestId('delivery-why').textContent).toContain('No answer from a review') })
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    await link(user, OTHER_PR)
    await answer('Unknown')
    expect(screen.getByTestId('delivery-why').textContent).toContain(`No log shows any work for the linked ${OTHER_PR}`)
    expect(stepTexts()).toContain('It worked')
    expect(stepTexts()).not.toContain('Approved')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${OTHER_PR}` }))
    await answer('Shipped')
  })

  it('reads the same when the commit is linked from the run that approved another pull request', async () => {
    const approval = edited(edited(refuserLog, RETRY_PR, OTHER_PR), '--request-changes', '--approve')
    const { show, user } = await open([writerLog, approval], REFUSED.refuser)
    await answer('Unknown')
    await link(user, '1a2b3c4')
    await user.click(await screen.findByRole('button', { name: 'Record it' }))
    await waitFor(() => { expect(stepTexts()).toContain('It worked') })
    for (const runId of [REFUSED.refuser, REFUSED.writer]) {
      visit(show, runId)
      await answer('Unknown')
      expect(screen.getByTestId('delivery-why').textContent).toContain(`No log shows any work for ${OTHER_PR}`)
      expect(stepTexts()).not.toContain('Approved')
    }
  })

  it('keeps the approval of one pull request when the same command also approved an unrelated one', async () => {
    const both = edited(refuserLog, `gh pr review ${RETRY_PR} --request-changes`, `gh pr review ${OTHER_PR} --approve && gh pr review ${RETRY_PR} --approve`)
    const { user } = await open([writerLog, both], REFUSED.writer)
    await answer('Unknown')
    expect(stepTexts().match(/Approved/g)).toHaveLength(1)
    await link(user, OTHER_PR)
    await waitFor(() => { expect(screen.getByTestId('delivery-why').textContent).toContain('No log shows any work') })
    expect(stepTexts().match(/Approved/g)).toHaveLength(1)
  })

  it('does not let the approval of one worked pull request count for the attempt of another', async () => {
    const renumbered = (log: MadeLog, from: string, to: string, hour: string): MadeLog =>
      ({ ...edited(edited(edited(log, from, to), RETRY_PR, OTHER_PR), /2026-11-10T\d\d/.exec(log.text)?.[0] ?? '', `2026-11-10T${hour}`), path: log.path.replace(from, to) })
    const otherWork = edited(renumbered(writerLog, '701', '706', '08'), '1a2b3c4', 'aaa1111')
    const otherApproval = renumbered(approvalLog, '702', '707', '11')
    const { page, user } = await open([writerLog, refuserLog, otherWork, otherApproval], REFUSED.writer)
    await answer('Not shipped')
    await user.click(screen.getByText('Record what the logs do not show'))
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await waitFor(() => { expect(stepTexts()).toContain('It worked') })
    await link(user, OTHER_PR)
    await answer('Unknown')
    expect(screen.getByTestId('delivery-why').textContent).toContain(`The approval of ${OTHER_PR} was given for another result`)
    expect(stepTexts()).toContain('Asked for changes')
    expect(stepTexts()).not.toContain('Approved')
    page.unmount()
    closeApps()

    // With no refusal to lift, the use still ships, and the approval still does not move.
    store.clear()
    const again = await open([writerLog, otherWork, otherApproval], REFUSED.writer)
    await answer('Unknown')
    await again.user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    await link(again.user, OTHER_PR)
    await waitFor(() => { expect(stepTexts()).toContain('aaa1111') })
    await answer('Shipped')
    expect(stepTexts()).not.toContain('Approved')
  })

  it('keeps an approval on a linked correction that the logs tie to no other pull request', async () => {
    const { user } = await open([writerLog, refuserLog, looseFix, laterApproval], REFUSED.writer)
    await answer('Unknown')
    await link(user, '5d6e7f8')
    await waitFor(() => { expect(steps()).toHaveLength(4) })
    expect(steps()[3]?.textContent).toContain('Approved')
  })

  it('ships a correction when the linked pull request was refused before it, and only then', async () => {
    const { show, user } = await open([refuserLog, looseFix, checkerLog], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(user, RETRY_PR)
    await waitFor(() => { expect(steps().map((step) => step.textContent)).toEqual([
      expect.stringContaining('commit not shown'),
      expect.stringContaining('Asked for changes'),
      expect.stringContaining('Attempt 2: Handed over 5d6e7f8'),
      expect.stringContaining('It worked'),
    ]) })
    await answer('Shipped')
    visit(show, REFUSED.refuser)
    await answer('Shipped')
  })

  it.each([
    ['refused after the correction', 'Not shipped', (log: MadeLog) => edited(log, '2026-11-10T10', '2026-11-11T10')],
    ['refused, and approved after the correction', 'Unknown', (log: MadeLog) => [log, laterApproval]],
    ['only approved', 'Unknown', () => approvalLog],
    ['refused by a review that the log does not show as sent', 'Unknown', (log: MadeLog) => edited(log, 'It retries forever.\\"', 'It retries forever.\\"; true')],
  ])('does not ship a correction when the linked pull request was %s', async (_name, status, reviewed) => {
    const { user } = await open([reviewed(refuserLog), looseFix, checkerLog].flat(), CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(user, RETRY_PR)
    await answer(status)
  })

  it('still says a change did not ship when its linked pull request was opened outside the logs and refused', async () => {
    const unopened = edited(edited(writerLog, ' && gh pr create --fill', ''), `\\n${RETRY_PR}`, '')
    expect(unopened.text).not.toContain(RETRY_PR)
    const { user } = await open([unopened, refuserLog], REFUSED.writer)
    await answer('Unknown')
    await link(user, RETRY_PR)
    await answer('Not shipped')
    expect(screen.getByTestId('delivery-why').textContent).toContain('asked for changes to attempt 1')
  })

  it('is not sure when a refusal of the last attempt cannot be placed', async () => {
    const answers = [
      { commit: '5d6e7f8', record: { kind: 'use', runId: CORRECTED.checker, at: null, result: 'worked', commit: '5d6e7f8' } },
      // The run that refused it is no longer in the index.
      { commit: '5d6e7f8', record: { kind: 'review', runId: UNKNOWN.unlinked, at: null, answer: 'changes-requested' } },
    ]
    store.set(STORE_KEY, JSON.stringify({ links: [], records: answers }))
    const { user } = await open([...REFUSED.logs, ...CORRECTED.logs], REFUSED.writer)
    await answer('Unknown')
    expect(screen.getByTestId('delivery-why').textContent).toContain('An answer recorded for 5d6e7f8 could not be placed')
    await openForm(user)
    expect(screen.getByText(/A review asked for changes/, { selector: 'li' }).textContent).toContain('(5d6e7f8). Not counted')
    await user.click(screen.getByRole('button', { name: 'Remove: A review asked for changes' }))
    await answer('Shipped')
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

  const openForm = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
    const summary = screen.getByText('Record what the logs do not show')
    if (summary.closest('details')?.open !== true) await user.click(summary)
  }
  const link = async (user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> => {
    await openForm(user)
    await user.type(screen.getByLabelText('Pull request address or commit'), `${text}{Enter}`)
    await screen.findByRole('button', { name: `Remove the link to ${text}` })
  }
  const record = async (user: ReturnType<typeof userEvent.setup>, what: string, by: RunId): Promise<void> => {
    await openForm(user)
    await user.selectOptions(screen.getByLabelText(/What happened to attempt/), what)
    await user.selectOptions(screen.getByLabelText('Where'), by)
    await user.click(screen.getByRole('button', { name: 'Record it' }))
  }
  const visit = (show: () => ReturnType<typeof render>, runId: RunId) => {
    cleanup()
    window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId }))
    return show()
  }
  const edited = (log: MadeLog, from: string, to: string): MadeLog => ({ ...log, text: log.text.replaceAll(from, to) })
  const [writerLog, refuserLog] = REFUSED.logs
  const [fixerLog, checkerLog] = CORRECTED.logs
  const approvalLog = edited(refuserLog, '--request-changes', '--approve')
  /** Another run's approval, sent after the correction. */
  const laterApproval = ((log: MadeLog): MadeLog => ({ ...log, path: log.path.replace('702', '705') }))(edited(edited(approvalLog, '2026-11-10T10', '2026-11-11T10'), '702', '705'))
  /** The fix, with nothing in its log that ties it to the refused change. */
  const looseFix = edited(fixerLog, '1a2b3c4..5d6e7f8', 'ad12345..5d6e7f8')

  it.each([
    ['writer', REFUSED.writer],
    ['reviewer', REFUSED.refuser],
  ] as const)('keeps an approval with the correction it reviewed when the %s removes the link', async (_who, remover) => {
    const { show, user } = await open([...REFUSED.logs, looseFix, checkerLog], REFUSED.writer)
    await answer('Not shipped')
    await link(user, '5d6e7f8')
    await answer('Unknown')
    await record(user, 'approved', CORRECTED.checker)
    await waitFor(() => { expect(steps()).toHaveLength(4) })
    expect(steps()[3]?.textContent).toContain('Approved')

    visit(show, remover)
    await answer('Unknown')
    await openForm(user)
    await user.click(screen.getByRole('button', { name: 'Remove the link to 5d6e7f8' }))
    await answer('Not shipped')
    expect(steps().map((step) => step.textContent)).toEqual([
      expect.stringContaining('Attempt 1: Handed over 1a2b3c4'),
      expect.stringContaining('Asked for changes'),
    ])

    // The approval is still the correction's, and brings back no removed link.
    visit(show, CORRECTED.checker)
    await waitFor(() => { expect(steps().map((step) => step.textContent)).toEqual([
      expect.stringContaining('Attempt 1: Handed over 5d6e7f8'),
      expect.stringContaining('Approved'),
    ]) })

    visit(show, REFUSED.writer)
    await answer('Not shipped')
    await link(user, '5d6e7f8')
    await waitFor(() => { expect(steps()).toHaveLength(4) })
    expect(steps()[3]?.textContent).toContain('Approved')
  })

  it('does not move an approval of the first attempt to a correction linked later', async () => {
    const { user } = await open([...REFUSED.logs, looseFix, edited(checkerLog, '5d6e7f8', '1a2b3c4')], REFUSED.writer)
    await answer('Not shipped')
    await record(user, 'approved', CORRECTED.checker)
    await answer('Unknown')
    expect(steps()).toHaveLength(3)
    await link(user, '5d6e7f8')
    await waitFor(() => { expect(steps().map((step) => step.textContent)).toEqual([
      expect.stringContaining('Attempt 1: Handed over 1a2b3c4'),
      expect.stringContaining('Asked for changes'),
      expect.stringContaining('Attempt 2: Handed over 5d6e7f8'),
    ]) })
    expect(screen.getByText(/A review approved it/, { selector: 'li' }).textContent).toContain('Not counted')
    await user.click(screen.getByRole('button', { name: 'Remove the link to 5d6e7f8' }))
    await waitFor(() => { expect(steps()).toHaveLength(3) })
    expect(steps()[2]?.textContent).toContain('Approved')
  })

  /** The same log as another run's: its number, its pull request and its hour. */
  const moved = (log: MadeLog, to: string, start: string, address = RETRY_PR): MadeLog => {
    const [from = ''] = /7\d\d(?=\.jsonl)/.exec(log.path) ?? []
    const [hour = ''] = /2026-11-\d\dT\d\d/.exec(log.text) ?? []
    return { ...edited(edited(edited(log, from, to), RETRY_PR, address), hour, start), path: log.path.replace(from, to), runId: runId(log.runId.replace(from, to)) }
  }
  const mergeAt = (start: string, tail = ''): MadeLog =>
    moved(edited(refuserLog, `gh pr review ${RETRY_PR} --request-changes --body \\"It retries forever.\\"`, `gh pr merge ${RETRY_PR} --squash${tail}`), '708', start)
  const why = (): string | null => screen.getByTestId('delivery-why').textContent
  /** The fix by a run that checked out the pull request, which no log shows being opened. */
  const checkedOutFix = proposedFix('git push', '   ad12345..5d6e7f8  retry -> retry')

  it.each([
    ['approved', 'Unknown', [laterApproval]],
    ['refused, and merged after the use', 'Not shipped', [refuserLog, mergeAt('2026-11-12T10')]],
  ])('does not send the person to the link of the attempt when its own run checked out a pull request that was %s', async (_name, before, logs) => {
    const { show, user } = await open([checkedOutFix, checkerLog, ...logs], CORRECTED.fixer)
    await answer(before)
    await link(user, '5d6e7f8')
    await record(user, 'worked', CORRECTED.checker)
    await waitFor(() => { expect(why()).toContain(`No log shows any work for ${RETRY_PR}`) })
    await answer('Unknown')
    expect(stepTexts()).toContain('Handed over 5d6e7f8')
    expect(stepTexts()).not.toContain('Approved')
    expect(next()).toBe(`Next: Look again once a run's log shows work for ${RETRY_PR}.`)
    visit(show, CORRECTED.checker)
    await waitFor(() => { expect(next()).toBe(`Next: Look again once a run's log shows work for ${RETRY_PR}.`) })
  })

  it('names the link to remove when a run that made no attempt brought the pull request', async () => {
    const { user } = await open([writerLog, moved(approvalLog, '702', '2026-11-10T10', OTHER_PR)], REFUSED.refuser)
    await answer('Unknown')
    await link(user, '1a2b3c4')
    await waitFor(() => { expect(why()).toContain(`No log shows any work for ${OTHER_PR}`) })
    expect(next()).toContain(`Remove the link that joins ${OTHER_PR} to this result`)
  })

  const otherWork = edited(moved(writerLog, '706', '2026-11-10T08', OTHER_PR), '1a2b3c4', 'aaa1111')
  const otherApproval = moved(approvalLog, '707', '2026-11-11T12', OTHER_PR)
  const refusedWork = edited(moved(writerLog, '709', '2026-11-10T07', EXPORT_PR), '1a2b3c4', 'bbb2222')
  const refusal = moved(refuserLog, '710', '2026-11-11T10', EXPORT_PR)

  it('does not let the approval of a worked pull request lift a refusal recorded on a commit tied to none', async () => {
    const { user } = await open([looseFix, checkerLog, otherWork, otherApproval], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'changes-requested', CORRECTED.checker)
    await answer('Not shipped')
    await record(user, 'worked', CORRECTED.checker)
    await waitFor(() => { expect(stepTexts()).toContain('It worked') })
    await answer('Not shipped')
    await link(user, OTHER_PR)
    await waitFor(() => { expect(stepTexts()).toContain('aaa1111') })
    await answer('Unknown')
    expect(why()).toContain(`The logs do not show that the approval of ${OTHER_PR} was given for this result`)
    expect(stepTexts()).toContain('Asked for changes')
    expect(stepTexts()).not.toContain('Approved')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${OTHER_PR}` }))
    await answer('Not shipped')
  })

  it('does not let one worked pull request lift the refusal of another on a commit tied to neither', async () => {
    const { user } = await open([looseFix, checkerLog, otherWork, otherApproval, refusedWork, refusal], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(user, EXPORT_PR)
    await answer('Not shipped')
    await link(user, OTHER_PR)
    await waitFor(() => { expect(stepTexts()).toContain('aaa1111') })
    await answer('Unknown')
    expect(stepTexts()).not.toContain('Approved')
  })

  /** What the page says, once it has an answer. */
  const said = async () => {
    await screen.findAllByTestId('delivery-step')
    return { status: screen.getByRole('heading', { level: 1 }).textContent, why: why(), next: next(), steps: steps().map((step) => step.textContent) }
  }

  it.each([
    ['41, then 61, with 41 approved last', RETRY_PR, OTHER_PR, RETRY_PR],
    ['41, then 61, with 61 approved last', RETRY_PR, OTHER_PR, OTHER_PR],
    ['61, then 41, with 41 approved last', OTHER_PR, RETRY_PR, RETRY_PR],
    ['61, then 41, with 61 approved last', OTHER_PR, RETRY_PR, OTHER_PR],
  ])('does not let two worked pull requests lift a refusal recorded by hand: linked %s', async (_name, first, second, later) => {
    const approvals = [RETRY_PR, OTHER_PR].map((address, i) => moved(approvalLog, String(715 + i), `2026-11-11T${address === later ? '13' : '12'}`, address))
    const { user } = await open([looseFix, checkerLog, writerLog, otherWork, ...approvals], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'changes-requested', CORRECTED.checker)
    await answer('Not shipped')
    await record(user, 'worked', CORRECTED.checker)
    await waitFor(() => { expect(stepTexts()).toContain('It worked') })
    await link(user, first)
    await answer('Unknown')
    await link(user, second)
    await waitFor(() => { expect(stepTexts()).toContain('aaa1111') })
    await waitFor(() => { expect(stepTexts()).toContain('1a2b3c4') })
    await answer('Unknown')
    expect(why()).toContain(`The logs do not show that the approval of ${later} was given for this result`)
    expect(stepTexts()).toContain('Asked for changes')
    expect(stepTexts()).not.toContain('Approved')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${first}` }))
    await waitFor(() => { expect(why()).toContain(`the approval of ${second}`) })
    await answer('Unknown')
    expect(stepTexts()).not.toContain('Approved')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${second}` }))
    await answer('Not shipped')
  })

  const retryApproval = moved(approvalLog, '712', '2026-11-11T13')
  const exportApproval = moved(approvalLog, '714', '2026-11-11T14', EXPORT_PR)
  const byHand = { commit: '5d6e7f8', record: { kind: 'review', runId: CORRECTED.checker, at: null, answer: 'changes-requested' } }
  /** One command that approves the export, refuses it, and approves another pull request. */
  const mixed = edited(refusal, `gh pr review ${EXPORT_PR} --request-changes`, `gh pr review ${EXPORT_PR} --approve && gh pr review ${OTHER_PR} --approve && gh pr review ${EXPORT_PR} --request-changes`)
  const mixedLast = edited(refusal, `gh pr review ${EXPORT_PR} --request-changes --body \\"It retries forever.\\"`, `gh pr review ${EXPORT_PR} --approve && gh pr review ${EXPORT_PR} -r && gh pr review ${OTHER_PR} --approve`)

  it.each<[string, string, number, readonly MadeLog[], readonly object[]]>([
    ['a refusal by hand and two approvals', 'Unknown', 0, [writerLog, retryApproval, otherWork, otherApproval, refusedWork], [byHand]],
    ['a refusal by hand, one from a log, and three approvals', 'Unknown', 0, [writerLog, retryApproval, otherWork, otherApproval, refusedWork, refusal, exportApproval], [byHand]],
    ['a refusal from a log and two approvals of others', 'Unknown', 0, [writerLog, retryApproval, otherWork, otherApproval, refusedWork, refusal], []],
    ['a refusal from a log that its own pull request lifts last', 'Shipped', 1, [writerLog, retryApproval, otherWork, otherApproval, refusedWork, refusal, exportApproval], []],
    ['a refusal by hand and an approval with no logged work', 'Unknown', 0, [retryApproval, otherWork, otherApproval, refusedWork, exportApproval], [byHand]],
    ['reviews of two in one command, the refusal last', 'Not shipped', 2, [writerLog, otherWork, refusedWork, mixed], []],
    ['reviews of two in one command, the approval of another last', 'Unknown', 1, [writerLog, otherWork, refusedWork, mixedLast], []],
  ])('says the same whatever order three pull requests are linked in, and with each left out: %s', async (_name, status, approvals, logs, records) => {
    const all = [RETRY_PR, OTHER_PR, EXPORT_PR]
    const used = { commit: '5d6e7f8', record: { kind: 'use', runId: CORRECTED.checker, at: null, result: 'worked', commit: '5d6e7f8' } }
    const { page, show } = await open([looseFix, checkerLog, ...logs], CORRECTED.fixer)
    page.unmount()
    const ordersOf = (links: readonly string[]): readonly (readonly string[])[] =>
      links.length < 2 ? [links] : links.flatMap((one) => ordersOf(links.filter((other) => other !== one)).map((rest) => [one, ...rest]))
    const sayings = async (links: readonly string[]) => {
      const heard: Awaited<ReturnType<typeof said>>[] = []
      for (const order of ordersOf(links)) {
        store.set(STORE_KEY, JSON.stringify({ links: order.map((address) => ({ openedFrom: CORRECTED.fixer, link: { kind: 'pull-request', address } })), records: [...records, used] }))
        visit(show, CORRECTED.fixer)
        heard.push(await said())
      }
      return heard
    }
    const [first, ...rest] = await sayings(all)
    expect(first?.status).toContain(status)
    expect(first?.steps.filter((step) => step.includes('Approved'))).toHaveLength(approvals)
    for (const other of rest) expect(other).toEqual(first)
    for (const left of all) {
      const [one, two] = await sayings(all.filter((address) => address !== left))
      expect(two).toEqual(one)
      if (records.length > 0) expect(one?.status).not.toContain('Shipped')
    }
  })

  /** A push that moves pull request 41's branch to the commit where 61 was then opened. */
  const joined = edited(moved(fixerLog, '717', '2026-11-10T07'), '5d6e7f8', 'aaa1111')
  const approvalOf = (address: string, n: string, start: string): MadeLog => moved(approvalLog, n, start, address)
  const refusalOf = (address: string, n: string, start: string): MadeLog => moved(refuserLog, n, start, address)
  const PAIR = [RETRY_PR, OTHER_PR] as const
  const bothOrders = [[RETRY_PR, OTHER_PR], [OTHER_PR, RETRY_PR]] as const

  describe.each(bothOrders)('two pull requests that a logged push joins, linked %s first', (first, second) => {
    it.each([
      ['a refusal of 41, then an approval of 61', [refusalOf(RETRY_PR, '718', '2026-11-11T10'), approvalOf(OTHER_PR, '719', '2026-11-11T13')], false, 'Not shipped'],
      ['a refusal of 61, then an approval of 41', [refusalOf(OTHER_PR, '718', '2026-11-11T10'), approvalOf(RETRY_PR, '719', '2026-11-11T13')], false, 'Not shipped'],
      ['a refusal by hand, then an approval of 61', [approvalOf(OTHER_PR, '719', '2026-11-11T13')], true, 'Not shipped'],
      ['a refusal by hand, then an approval of 41', [approvalOf(RETRY_PR, '719', '2026-11-11T13')], true, 'Not shipped'],
      ['a refusal by hand, then approvals of both', PAIR.map((address, i) => approvalOf(address, String(718 + i), `2026-11-11T${String(12 + i)}`)), true, 'Not shipped'],
    ] as const)('never ships a commit of neither over %s', async (_name, reviews, byPerson, unlinked) => {
      const { user } = await open([writerLog, joined, otherWork, looseFix, checkerLog, ...reviews], CORRECTED.fixer)
      await answer('Unknown')
      if (byPerson) await record(user, 'changes-requested', CORRECTED.checker)
      await record(user, 'worked', CORRECTED.checker)
      await answer(byPerson ? unlinked : 'Shipped')
      for (const address of [first, second]) {
        await link(user, address)
        await waitFor(() => { expect(why()).toContain('was given for this result, and a review asked for changes to this one') })
        await answer('Unknown')
        expect(stepTexts()).toContain('aaa1111')
        expect(stepTexts()).not.toContain('Approved')
      }
      await user.click(screen.getByRole('button', { name: `Remove the link to ${first}` }))
      await waitFor(() => { expect(screen.queryByRole('button', { name: `Remove the link to ${first}` })).toBeNull() })
      await answer('Unknown')
      await user.click(screen.getByRole('button', { name: `Remove the link to ${second}` }))
      await answer(byPerson ? unlinked : 'Shipped')
    })
  })

  it.each([RETRY_PR, OTHER_PR])('does not let the approval of %s lift a refusal by hand on a commit that a push gives to two pull requests', async (approved) => {
    const { user } = await open([writerLog, fixerLog, edited(moved(writerLog, '706', '2026-11-11T10', OTHER_PR), '1a2b3c4', '5d6e7f8'), checkerLog, approvalOf(approved, '719', '2026-11-11T13')], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'changes-requested', CORRECTED.checker)
    await record(user, 'worked', CORRECTED.checker)
    await waitFor(() => { expect(why()).toContain(`The logs do not show that the approval of ${approved} was given for this result`) })
    await answer('Unknown')
    expect(stepTexts()).not.toContain('Approved')
  })

  it('lets the pull request that alone owns the commit lift a refusal by hand, and no other refusal', async () => {
    const logs = [writerLog, fixerLog, checkerLog, approvalOf(RETRY_PR, '719', '2026-11-11T13')]
    const { page, user } = await open(logs, CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'changes-requested', CORRECTED.checker)
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    expect(stepTexts()).toContain('Approved')
    page.unmount()
    closeApps()

    store.clear()
    const again = await open([...logs, refusedWork, refusal], CORRECTED.fixer)
    await answer('Unknown')
    await record(again.user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(again.user, EXPORT_PR)
    await answer('Unknown')
    expect(why()).toContain(`The approval of ${RETRY_PR} does not answer every review of this result`)
    await again.user.click(screen.getByRole('button', { name: `Remove the link to ${EXPORT_PR}` }))
    await answer('Shipped')
  })

  it('keeps a shipped loose commit free of another run’s self-approval', async () => {
    const own = edited(approvalOf(RETRY_PR, '719', '2026-11-11T13'), '000000719', '000000701').text
    const { user } = await open([{ ...writerLog, text: writerLog.text + own }, looseFix, checkerLog], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(user, RETRY_PR)
    await waitFor(() => { expect(stepTexts()).toContain('1a2b3c4') })
    await answer('Shipped')
    expect(stepTexts()).toContain('It worked')
    expect(stepTexts()).not.toContain('Approved')
  })

  it('does not let a run approve its own pull request by way of a commit that another run made', async () => {
    // The writer's own approval counts for nothing on its pull request, so it lifts nothing here either.
    const own = edited(approvalOf(RETRY_PR, '719', '2026-11-11T13'), '000000719', '000000701').text
    const { user } = await open([{ ...writerLog, text: writerLog.text + own }, refusalOf(RETRY_PR, '718', '2026-11-11T10'), looseFix, checkerLog], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(user, RETRY_PR)
    await answer('Unknown')
    expect(why()).toContain('a review asked for changes to this one')
    expect(stepTexts()).not.toContain('Approved')
    await user.click(screen.getByRole('button', { name: `Remove the link to ${RETRY_PR}` }))
    await answer('Shipped')
  })

  it.each([
    ['the writer, linking 61', REFUSED.writer, OTHER_PR, '11'],
    ['the writer, linking 61, approved first', REFUSED.writer, OTHER_PR, '09:30'],
    ['the other writer, linking 41', runId(REFUSED.writer.replace('701', '706')), RETRY_PR, '11'],
  ])('never turns two approvals into a refusal: opened from %s', async (_name, from, other, hour) => {
    const second = approvalOf(OTHER_PR, '707', hour === '11' ? '2026-11-10T11' : '2026-11-10T09')
    const { user } = await open([writerLog, approvalLog, otherWork, hour === '11' ? second : edited(second, 'T09:0', 'T09:3')], from)
    await answer('Unknown')
    await user.click(screen.getByRole('button', { name: 'Record it' }))
    await answer('Shipped')
    await link(user, other)
    await waitFor(() => { expect(stepTexts()).toContain('aaa1111') })
    await waitFor(() => { expect(stepTexts()).toContain('1a2b3c4') })
    expect(screen.getByTestId('screen-delivery').textContent).not.toMatch(/asked for changes to|Asked for changes/)
    if (from === REFUSED.writer) {
      await answer('Shipped')
      expect(stepTexts().match(/Approved/g)).toHaveLength(1)
    }
    await user.click(screen.getByRole('button', { name: `Remove the link to ${other}` }))
    await answer('Shipped')
  })

  it('lets a pull request lift its own refusal of a linked correction, and a person lift any', async () => {
    const refusedAgain = moved(refuserLog, '711', '2026-11-11T10')
    const approvedLast = moved(approvalLog, '712', '2026-11-11T12')
    const { page, user } = await open([writerLog, looseFix, checkerLog, refusedAgain, approvedLast], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await link(user, RETRY_PR)
    await waitFor(() => { expect(stepTexts()).toContain('Asked for changes') })
    await answer('Shipped')
    expect(stepTexts()).toContain('Approved')
    page.unmount()
    closeApps()

    store.clear()
    const judge = moved(checkerLog, '713', '2026-11-11T13')
    const again = await open([looseFix, checkerLog, judge, otherWork, otherApproval], CORRECTED.fixer)
    await answer('Unknown')
    await record(again.user, 'changes-requested', CORRECTED.checker)
    await answer('Not shipped')
    await record(again.user, 'worked', CORRECTED.checker)
    await record(again.user, 'approved', judge.runId)
    await answer('Shipped')
    await link(again.user, OTHER_PR)
    await waitFor(() => { expect(stepTexts()).toContain('aaa1111') })
    await answer('Shipped')
    expect(stepTexts().match(/Approved/g)).toHaveLength(1)
  })

  it.each([
    ['after the use', 'Unknown', mergeAt('2026-11-12T10')],
    ['between the correction and the use', 'Unknown', mergeAt('2026-11-11T10')],
    ['after the use, as far as the log shows', 'Unknown', mergeAt('2026-11-12T10', '; true')],
    ['before the correction', 'Shipped', mergeAt('2026-11-10T12')],
  ])('reads a linked pull request with no logged work, refused and then merged %s, as %s', async (_name, status, merge) => {
    expect(merge.text).toContain('gh pr merge')
    const { show, user } = await open([refuserLog, looseFix, checkerLog, merge], CORRECTED.fixer)
    await answer('Unknown')
    await record(user, 'worked', CORRECTED.checker)
    await answer('Shipped')
    await link(user, RETRY_PR)
    await waitFor(() => { expect(stepTexts()).toContain('Merge') })
    await answer(status)
    if (status === 'Unknown') expect(next()).toContain(`Remove the link to ${RETRY_PR}`)
    visit(show, REFUSED.refuser)
    await answer(status)
  })

  it('reads that merge the same when the commit is linked from the run that refused', async () => {
    const { user } = await open([refuserLog, looseFix, checkerLog, mergeAt('2026-11-12T10')], REFUSED.refuser)
    await answer('Not shipped')
    await link(user, '5d6e7f8')
    await record(user, 'worked', CORRECTED.checker)
    await waitFor(() => { expect(stepTexts()).toContain('It worked') })
    await answer('Unknown')
    expect(next()).toContain(`Remove the link that joins ${RETRY_PR} to this result`)
  })

  it('joins a run to no goal when it tried results of two', async () => {
    const tried = (commit: string) => ({ commit, record: { kind: 'use', runId: UNKNOWN.unlinked, at: null, result: 'worked', commit } })
    store.set(STORE_KEY, JSON.stringify({ links: [], records: [tried('1a2b3c4'), tried('9c8b7a6')] }))
    await open([...REFUSED.logs, ...UNKNOWN.logs], UNKNOWN.unlinked)
    await answer('Unknown')
    expect(screen.queryAllByTestId('delivery-step')).toEqual([])
    expect(screen.getByTestId('delivery-why').textContent).toContain('No run is linked')
  })

  it('takes no answer for an attempt whose log shows no commit, and says so', async () => {
    // The fix only opens a pull request, so nothing says which result an answer would be for.
    const fix = edited(edited(looseFix, 'git push', 'gh pr create --fill'), '   ad12345..5d6e7f8  retry -> retry', EXPORT_PR)
    const bare = { ...fix, text: fix.text.replace('git commit -am', 'echo').replace('[retry 5d6e7f8] Stop after three tries', 'ok') }
    const { user } = await open([...REFUSED.logs, bare, checkerLog], REFUSED.writer)
    await answer('Not shipped')
    await link(user, EXPORT_PR)
    await answer('Unknown')
    expect(steps()[2]?.textContent).toContain('commit not shown')
    expect(screen.queryByRole('button', { name: 'Record it' })).toBeNull()
    expect(screen.getByTestId('delivery-no-answer').textContent).toContain('No log shows the commit of attempt 2')
    expect(next()).toContain('Hand attempt 2 over again')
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
  const use = (commit: string): SavedAnswer => ({ commit, record: { kind: 'use', runId: CORRECTED.checker, at: instant(5), result: 'worked', commit } })
  const saved = (...records: readonly SavedAnswer[]) => ({ links: [], records })

  it('stays with its commit: a shared pull request does not bring it', () => {
    const one = saved(use('aaaaaaa'))
    expect(answersFor(one, { pullRequests: [P1], commits: ['bbbbbbb'] })).toEqual([])
    expect(answersFor(one, { pullRequests: [], commits: ['aaaaaaa1234'] })).toHaveLength(1)
    expect(answersFor(one, { pullRequests: [P1], commits: [] })).toEqual([])
    expect(commitsNaming(one, CORRECTED.checker)).toEqual(['aaaaaaa'])
    expect(commitsNaming(one, REFUSED.writer)).toEqual([])
  })

  it('drops the earliest misplaced answer first, and one the reader could not place', async () => {
    const reader = await app(REFUSED.logs)
    const view = await reader.ask(REFUSED.goal)
    const [attempt] = view.attempts
    if (attempt === undefined) throw new Error('no attempt')
    const review = { runId: CORRECTED.checker, answer: 'approved', confirmed: true, source: 'recorded', pullRequest: null, separate: true } as const
    const approval = (at: number | null, commit: string): SavedAnswer => ({
      commit, record: { kind: 'review', runId: CORRECTED.checker, at: at === null ? null : instant(at), answer: 'approved' },
    })
    const held = { ...view, attempts: [{ ...attempt, reviews: [5, 6, 7].map((at) => ({ ...review, at: instant(at) })) }] }
    const [right, late, early] = [approval(5, '1a2b3c4'), approval(7, '5d6e7f8'), approval(6, '5d6e7f8')] as const
    expect(misplacedIn(held, [right, late, early])).toBe(early)
    expect(misplacedIn(held, [right])).toBeNull()
    expect(misplacedIn({ ...held, attempts: held.attempts.map((a) => ({ ...a, commit: null })) }, [right])).toBe(right)
    // The checker's log is not in this index, and the answer gives no time.
    const gone = approval(null, '1a2b3c4')
    expect(misplacedIn(view, [gone])).toBe(gone)
  })

  it('reads back what it wrote, and drops only what is broken', () => {
    const good = use('aaaaaaa')
    const did = { commit: 'aaaaaaa', record: { kind: 'attempt', runId: REFUSED.writer, at: null } }
    const link = { openedFrom: 'claude_code:run', link: { kind: 'commit', commit: 'aaaaaaa' } }
    expect(readSaved(JSON.stringify({ links: [link, { openedFrom: 'x', link: { kind: 'commit', commit: 'main' } }], records: [good, { ...good, record: { kind: 'use' } }, { record: good.record }, did, 7] })))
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
    const review = { runId: REFUSED.writer, at: first.at, answer: 'approved', confirmed: true, source: 'log', pullRequest: RETRY_PR, separate: true } as const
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
