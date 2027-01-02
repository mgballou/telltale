// @vitest-environment jsdom
// A run whose log holds no token usage, in the whole app over the real reader: no screen may read
// that as 0 tokens.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { hashOf } from '../src/routes'
import type { Route } from '../src/routes'
import { AS_OF, app, closeApps } from './delivery-app'
import type { MadeLog } from './delivery-fixtures'
import { REFUSED, UNKNOWN } from './delivery-fixtures'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: AS_OF })
  // jsdom has a `Uint8Array` of its own, and a message brings Node's: the bridge refuses the bytes.
  vi.stubGlobal('Uint8Array', structuredClone(new Uint8Array(0)).constructor)
  const noDraw = (): undefined => undefined
  const context = new Proxy<Record<string, unknown>>({ measureText: (text: string) => ({ width: text.length * 7 }) }, { get: (target, name) => target[String(name)] ?? noDraw })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
})
afterEach(() => {
  cleanup()
  closeApps()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const unmetered = UNKNOWN.logs.filter((log) => log.runId === UNKNOWN.unmetered)
const metered = REFUSED.logs[0]

async function open(logs: readonly MadeLog[], route: Route): Promise<void> {
  const { client } = await app(logs)
  window.history.replaceState(null, '', hashOf(route))
  render(<App reader={{ client, onNote: () => () => undefined }} />)
}
const hero = (): HTMLElement => screen.getByTestId('record-hero')
const cell = (label: string): HTMLElement => {
  const found = screen.getAllByTestId('stat-cell').find((c) => c.dataset['label'] === label)
  if (found === undefined) throw new Error(`No ${label} cell`)
  return found
}
const tipOf = (el: HTMLElement): string => {
  fireEvent.mouseEnter(el)
  const text = screen.getByRole('tooltip').textContent
  fireEvent.mouseLeave(el)
  return text
}

it('says on a run’s page that its tokens are unmeasured, in the header and for each tool it used', async () => {
  await open(unmetered, { screen: 'record', runId: UNKNOWN.unmetered })
  await waitFor(() => { expect(screen.getByTestId('screen-record').dataset['state']).toBe('view') })
  expect(hero().textContent).toBe('Est. —(unmeasured)tokens unmeasured')
  expect(hero().getAttribute('aria-label')).toBe('Estimated cost Est. — (unmeasured), tokens unmeasured')
  expect(tipOf(hero())).toMatch(/^price table .* · no token usage in log$/)
  // It ran three commands and read no file: the second is a true zero.
  expect(cell('Command').querySelector('[data-slot="value"]')?.textContent).toBe('3')
  expect(tipOf(cell('Command'))).toBe('tokens unmeasured: the API call carried no usage')
  expect(tipOf(cell('Read'))).toBe('0 tok')
})

it('says beside the Index’s Est. $ that the tokens are unmeasured when no run in the range has any', async () => {
  await open(unmetered, { screen: 'index' })
  await waitFor(() => { expect(screen.getByTestId('rail-cost').textContent).toBe('Est. —') })
  expect(screen.getByTestId('rail-tokens').textContent).toBe('tokens unmeasured')
})

it('adds up the tokens it has when one run of two has none', async () => {
  await open([...unmetered, metered], { screen: 'index' })
  await waitFor(() => { expect(screen.getByTestId('rail-tokens').textContent).toBe('450 tok') })
})
