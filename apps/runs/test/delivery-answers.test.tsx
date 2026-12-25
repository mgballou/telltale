// @vitest-environment jsdom
// One rule, over generated cases: an answer a person recorded counts only for the result they gave
// it for. Each case is a random walk through the screen's own controls, over the real reader.
// A model beside the page keeps which result each answer was given for, and what the page says is
// checked against it after every step.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { RunId } from 'agent-logs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import type { ReaderClient } from '../src/reader/api'
import { hashOf } from '../src/routes'
import { app, closeApps } from './delivery-app'
import type { MadeLog } from './delivery-fixtures'
import { CORRECTED, EXPORT_PR, REFUSED, RETRY_PR, UNKNOWN } from './delivery-fixtures'

const store = new Map<string, string>()
let views = 0
beforeEach(() => {
  store.clear()
  vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) })
  // jsdom has a `Uint8Array` of its own, and a message brings Node's: the bridge refuses the bytes.
  vi.stubGlobal('Uint8Array', structuredClone(new Uint8Array(0)).constructor)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
  const mark = performance.mark.bind(performance)
  vi.spyOn(performance, 'mark').mockImplementation((name, options) => {
    if (name === 'runs:delivery-page') views += 1
    return mark(name, options)
  })
})
afterEach(() => {
  cleanup()
  closeApps()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const edited = (log: MadeLog, from: string, to: string): MadeLog => ({ ...log, text: log.text.replaceAll(from, to) })
const [fixer, checker] = CORRECTED.logs
/** The fix, with nothing in its log that ties it to the refused change. */
const looseFix = edited(fixer, '1a2b3c4..5d6e7f8', 'ad12345..5d6e7f8')
/** The same fix, which only opens a pull request: no log shows its commit. */
const noCommit = edited(edited(edited(edited(looseFix, 'git push', 'gh pr create --fill'), '   ad12345..5d6e7f8  retry -> retry', EXPORT_PR), 'git commit -am', 'echo'), '[retry 5d6e7f8] Stop after three tries', 'ok')

const RUNS: readonly RunId[] = [REFUSED.writer, REFUSED.refuser, CORRECTED.fixer, CORRECTED.checker, UNKNOWN.unlinked, UNKNOWN.unmetered]
const NOT_LOGGED = ['abcdef1', 'abcdef2', 'https://github.com/example-org/example-app/pull/61']
const LINKS = ['1a2b3c4', '5d6e7f8', '9c8b7a6', RETRY_PR, EXPORT_PR, ...NOT_LOGGED]
type What = 'worked' | 'failed' | 'approved' | 'changes-requested'
const WHAT: readonly What[] = ['worked', 'failed', 'approved', 'changes-requested']
/** How the chain words each answer, and how the list of entries does. */
const STEP: Readonly<Record<What, string>> = { worked: 'It worked', failed: 'It failed', approved: 'Approved', 'changes-requested': 'Asked for changes' }
const ENTRY: Readonly<Record<What, string>> = { worked: 'it worked', failed: 'it failed', approved: 'approved it', 'changes-requested': 'asked for changes' }

/** The same numbers for the same seed, so a failing walk can be run again. */
function dice(seed: number): <T>(of: readonly T[]) => T | undefined {
  let state = Math.imul(seed, 2654435761) >>> 0
  return (of) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return of[Math.floor((state / 2 ** 32) * of.length)]
  }
}

const DID = 'This run did the work'
// A role query reads every style on the page, and a walk asks hundreds of times.
const allButtons = (): readonly HTMLElement[] => [...document.querySelectorAll('button')]
const button = (name: string): HTMLElement | null => allButtons().find((b) => b.textContent === name) ?? null
const buttons = (start: string): readonly HTMLElement[] => allButtons().filter((b) => b.getAttribute('aria-label')?.startsWith(start) === true)
const linked = (): readonly string[] => buttons('Remove the link to ').map((b) => b.getAttribute('aria-label')?.slice(19) ?? '')

interface Seen { shipped: number; heldBack: number; answers: number; notLogged: number }

async function walk(client: ReaderClient, seed: number, seen: Seen): Promise<readonly string[]> {
  const pick = dice(seed)
  const wrong = new Map<string, string>()
  const path: string[] = []
  const given: { readonly what: What; readonly result: string }[] = []
  /** The first step of the walk that breaks each rule. */
  const fault = (rule: string, what: string): void => {
    if (!wrong.has(rule)) wrong.set(rule, `${rule} (${what}): ${path.join(' > ')}`)
  }
  /** A person who says it again says it of new work, so each time is another result. */
  let said = 0

  const settled = async (step: string, act: () => void): Promise<void> => {
    const before = views
    path.push(step)
    act()
    await waitFor(() => { expect(views).toBeGreaterThan(before) }, { interval: 2 })
  }
  const visit = (runId: RunId): Promise<void> =>
    settled(`open ${runId.slice(-3)}`, () => {
      cleanup()
      window.history.replaceState(null, '', hashOf({ screen: 'delivery', runId }))
      render(<App reader={{ client, onNote: () => () => undefined }} />)
    })
  /** A result is its commit. With none shown, it is only what the page held when the answer was given. */
  const resultOf = (attempt: string): string =>
    /Handed over ([0-9a-f]{7})/.exec(attempt)?.[1] ?? JSON.stringify(['no commit', said, [...linked()].sort(), attempt.replace(/^.*?commit not shown/, '')])

  const check = (): void => {
    const status = screen.getByTestId('screen-delivery').dataset['state'] ?? ''
    let result = ''
    const placed: string[] = []
    for (const { textContent: text } of screen.queryAllByTestId('delivery-step')) {
      if (/^.Attempt \d/.test(text)) result = resultOf(text)
      if (!text.includes('you recorded this') || text.includes('does not count')) continue
      const what = WHAT.find((w) => text.includes(`: ${STEP[w]}`))
      placed.push(`${String(what)} ${result}`)
      if (!given.some((g) => g.what === what && g.result === result)) fault('An answer moved to another result', `${String(what)} to ${result}`)
    }
    const has = (what: What): boolean => given.some((g) => g.what === what && g.result === result)
    if (status === 'shipped') {
      seen.shipped += 1
      if (!has('worked')) fault('Shipped, but nobody verified it', result)
      if (has('changes-requested') && !has('approved')) fault('Shipped over a refusal', result)
    }
    if (given.some((g) => !placed.includes(`${g.what} ${g.result}`))) seen.heldBack += 1
    if (linked().some((l) => NOT_LOGGED.includes(l))) {
      seen.notLogged += 1
      if (status !== 'unknown') fault('Sure, with a link that no log shows', status)
    }
  }

  await visit(pick(RUNS) ?? REFUSED.writer)
  check()
  for (let step = 0; step < 14; step += 1) {
    const did = button(DID)
    const record = button('Record it')
    const drops = buttons('Remove')
    const move = pick(['visit', 'link', 'link', 'drop', 'drop', ...(did === null ? [] : ['did', 'did', 'did']), ...(record === null ? [] : ['record', 'record', 'record'])])
    if (move === 'visit') {
      await visit(pick(RUNS) ?? REFUSED.writer)
    } else if (move === 'link') {
      const text = pick(LINKS.filter((l) => !linked().includes(l)))
      if (text === undefined) continue
      const field = screen.getByLabelText('Pull request address or commit')
      fireEvent.change(field, { target: { value: text } })
      await settled(`link ${text}`, () => { fireEvent.keyDown(field, { key: 'Enter' }) })
    } else if (move === 'did' && did !== null) {
      said += 1
      await settled('did the work', () => { fireEvent.click(did) })
    } else if (move === 'record' && record !== null) {
      const what = pick<What>(['worked', ...WHAT]) ?? 'worked'
      fireEvent.change(screen.getByLabelText(/What happened to attempt/), { target: { value: what } })
      const where = screen.getByLabelText<HTMLSelectElement>('Where')
      fireEvent.change(where, { target: { value: pick([...where.options])?.value ?? '' } })
      if (record.hasAttribute('disabled')) continue
      const last = screen.getAllByTestId('delivery-step').findLast((s) => /^.Attempt \d/.test(s.textContent))
      const result = resultOf(last?.textContent ?? '')
      if (given.some((g) => g.what === what && g.result === result)) continue
      given.push({ what, result })
      seen.answers += 1
      await settled(`record ${what}`, () => { fireEvent.click(record) })
    } else if (move === 'drop') {
      const drop = pick(drops)
      const label = drop?.getAttribute('aria-label') ?? ''
      const what = WHAT.find((w) => label.endsWith(ENTRY[w]))
      const held = given.filter((g) => g.what === what)
      // Two entries can read the same, and then the model cannot tell which one goes.
      if (drop === undefined || held.length > 1) continue
      if (held[0] !== undefined) given.splice(given.indexOf(held[0]), 1)
      await settled(label, () => { fireEvent.click(drop) })
    }
    check()
  }
  return [...wrong.values()]
}

it.each([
  ['shows a commit', looseFix],
  ['shows no commit', noCommit],
] as const)('counts an answer only for the result it was given for, when the fix %s', async (_name, fix) => {
  const { client } = await app([...REFUSED.logs, fix, checker, ...UNKNOWN.logs])
  const seen: Seen = { shipped: 0, heldBack: 0, answers: 0, notLogged: 0 }
  const wrong: string[] = []
  for (let seed = 1; seed <= 40; seed += 1) {
    store.clear()
    wrong.push(...(await walk(client, seed, seen)).map((w) => `seed ${String(seed)}: ${w}`))
  }
  expect(wrong).toEqual([])
  // The walks did reach what they are for.
  expect(seen.shipped).toBeGreaterThan(20)
  expect(seen.heldBack).toBeGreaterThan(20)
  expect(seen.answers).toBeGreaterThan(40)
  expect(seen.notLogged).toBeGreaterThan(20)
}, 120_000)
