// @vitest-environment jsdom

import { resolve } from 'node:path'

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { PACKAGE_NAME, PRICES_VERSION } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import readerPackage from 'agent-logs/package.json'
import { afterEach, expect, it } from 'vitest'

import app from '../package.json'
import { APP_NAME } from '../src/app-name'
import type { Transport } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { ReaderService } from '../src/reader/service'
import { SourcesScreen } from '../src/routes/sources'

afterEach(cleanup)

async function fixtureReader() {
  const path = resolve(import.meta.dirname, '../../../packages/agent-logs/fixtures/runs/codex')
  const folders = [{ path, runner: 'codex', host: null }] as const
  const emptyStore = { read: () => Promise.resolve(new Uint8Array()), write: () => Promise.resolve() }
  let receive: Parameters<Transport['onMessage']>[0] = () => undefined
  const reader = new ReaderService({
    files: () => nodeFileAccess(),
    host: { gitCommonDir: () => Promise.resolve(null), agySummaries: () => Promise.resolve([]) },
    store: emptyStore,
    sources: {
      config: emptyStore,
      opened: () => Promise.resolve(folders),
      onOpened: () => undefined,
      openFolder: () => Promise.resolve(folders),
      closeFolder: () => Promise.resolve([]),
      defaults: () => Promise.resolve({ machineName: null, roots: folders }),
    },
    emit: (event) => { receive({ event }) },
    note: () => undefined,
    clock: () => performance.now(),
    now: Date.now,
  })
  const client = readerClient({
    send(message) {
      if ('call' in message) {
        void reader.handle(message.id, message.call, message.params).then((reply) => { receive(reply) })
      }
    },
    onMessage(listener) {
      receive = listener
      return () => { receive = () => undefined }
    },
  })
  await reader.idle()
  expect(reader.runCount).toBeGreaterThan(0)
  return client
}

it('opens About from the Sources footer, copies four lines and returns focus on Escape', async () => {
  const user = userEvent.setup()
  render(<SourcesScreen client={await fixtureReader()} />)
  await screen.findByText('codex', { exact: true })
  const version = within(screen.getByRole('contentinfo')).getByRole('button', { name: `v${app.version}` })
  await user.click(version)
  const dialog = screen.getByRole('dialog', { name: `About ${APP_NAME}` })
  expect(dialog.textContent).toContain(app.version)
  expect(dialog.textContent).toContain(PACKAGE_NAME)
  expect(dialog.textContent).toContain(PRICES_VERSION)

  await user.click(within(dialog).getByRole('button', { name: 'Copy' }))
  await waitFor(() => {
    expect(within(dialog).getByRole('status').textContent).toBe('Copied')
  })
  expect((await navigator.clipboard.readText()).split('\n')).toEqual([
    `App: ${APP_NAME}`,
    `App version: ${app.version}`,
    `Reader: ${PACKAGE_NAME} ${readerPackage.version}`,
    `Price list: ${PRICES_VERSION}`,
  ])

  await user.keyboard('{Escape}')
  await waitFor(() => {
    expect(document.activeElement).toBe(version)
  })
  expect(screen.queryByRole('dialog')).toBeNull()
})
