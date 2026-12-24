// @vitest-environment jsdom
import { resolve } from 'node:path'

import { nodeFileAccess } from 'agent-logs/node'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import type { EventMessage, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { ReaderService } from '../src/reader/service'

beforeEach(() => {
  window.location.hash = '#/'
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-26T12:00:00Z'))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    disconnect = vi.fn()
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function launch(withLogs: boolean) {
  let release = (): void => undefined
  const gate = new Promise<void>((resolveGate) => { release = resolveGate })
  const path = resolve('../../packages/agent-logs/fixtures/runs/codex')
  const files = nodeFileAccess()
  const store = { read: () => Promise.resolve(new Uint8Array()), write: () => Promise.resolve() }
  let receive: (message: EventMessage | ReplyMessage) => void = () => undefined
  const service = new ReaderService({
    files: () => ({
      ...files,
      list: async (dir) => {
        await gate
        return files.list(dir)
      },
    }),
    host: { gitCommonDir: () => Promise.resolve(null), agySummaries: () => Promise.resolve([]) },
    store,
    emit: (event) => { receive({ event }) },
    note: () => undefined,
    clock: () => performance.now(),
    now: Date.now,
    sources: {
      config: store,
      opened: () => Promise.resolve([]),
      onOpened: () => undefined,
      openFolder: () => Promise.resolve([]),
      closeFolder: () => Promise.resolve([]),
      defaults: () => Promise.resolve({ machineName: 'Fixture', roots: withLogs ? [{ path, runner: 'codex', host: null }] : [] }),
    },
  })
  const client = readerClient({
    onMessage(handler) {
      receive = handler
      return () => undefined
    },
    send(message) {
      if ('call' in message) void service.handle(message.id, message.call, message.params).then(receive)
    },
  })
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  return async () => {
    release()
    await service.idle()
  }
}

it('takes an empty profile from the Index to Add folder', async () => {
  const user = userEvent.setup()
  launch(false)
  await screen.findByText('No sources configured — open Sources to add log folders')
  expect(screen.getByTestId('topbar-breadcrumb').textContent).toBe('All projects')
  expect(screen.getByTestId('topbar-sources').textContent).toBe('Sources (0)')
  expect(screen.getByTestId('rail-cost').textContent).toBe('$0.00')
  expect(screen.getByTestId('rail-tokens').textContent).toBe('0 tok')
  await user.click(screen.getByText('Add log folders'))
  await screen.findByText('No log folders configured yet.')
  expect(window.location.hash).toBe('#/sources')
  expect(screen.getByRole('button', { name: /Add folder/ })).toBeTruthy()
})

it('keeps the loading dash until the first runs land', async () => {
  const finish = launch(true)
  await screen.findByText('Scanning logs…')
  await waitFor(() => { expect(screen.getByTestId('topbar-sources').dataset['dot']).toBe('scanning') })
  const cost = screen.getByTestId('rail-cost').textContent
  await act(finish)
  expect(cost).toBe('—')
  expect(screen.getByTestId('galaxy-canvas').getAttribute('aria-label')).toMatch(/[1-9]\d* runs/)
  expect(screen.queryByText('Scanning logs…')).toBeNull()
})

it('distinguishes an empty range, an unmatched query and hidden sources', async () => {
  const user = userEvent.setup()
  await act(launch(true))
  await user.click(screen.getByText('24h'))
  await screen.findByText('No runs match active filters')
  await user.click(screen.getByText('All'))
  await waitFor(() => { expect(screen.queryByTestId('galaxy-prompt')).toBeNull() })
  await user.keyboard('{Control>}k{/Control}zznomatch')
  await screen.findByText("No matching runs, files, or tools for 'zznomatch'")
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('checkbox'))
  await screen.findByText('showing 0 of 1 sources · all hidden')
  expect(screen.getByTestId('rail-tokens').textContent).toBe('0 tok')
  await user.click(screen.getByText('Reset'))
  await waitFor(() => { expect(screen.getByTestId('rail-tokens').textContent).not.toBe('0 tok') })
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true')
})
