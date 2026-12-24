// The app's reader over made-up logs, as the app runs it: files on disk, the scan, the worker, the
// bridge and `readerClient`. The delivery reader's tests and the screen's tests share it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { absPath, instant } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { expect } from 'vitest'

import type { ReaderClient } from '../src/reader/api'
import type { Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { serveBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import type { DeliveryGoal, DeliveryView } from '../src/reader/delivery-types'
import { overTheWire } from '../src/reader/wire'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'
import type { MadeLog } from './delivery-fixtures'

const cleanups: (() => void)[] = []
/** Closes every reader and deletes its logs; for `afterEach`. */
export function closeApps(): void {
  for (const c of cleanups.splice(0)) c()
}

export const AS_OF = instant(Date.parse('2026-11-13T09:00:00Z'))

function services(folders: readonly SourceFolder[]): ReaderHostServices {
  const files = nodeFileAccess()
  let config = new Uint8Array(0)
  let snapshot = new Uint8Array(0)
  return {
    stat: (path) => files.stat(path),
    list: async (path) =>
      Promise.all(
        (await files.list(path)).map(async (e) => {
          const s = await files.stat(absPath(join(path, e.name)))
          return { name: e.name, isDirectory: e.isDirectory, sizeBytes: s?.sizeBytes ?? 0, mtimeMs: s?.mtimeMs ?? 0 }
        }),
      ),
    read: (path, offset, length) => files.readRange(path, offset, length),
    gitCommonDirs: (cwds) => Promise.resolve(cwds.map(() => null)),
    agySummaries: () => Promise.resolve([]),
    readSnapshot: () => Promise.resolve(snapshot),
    writeSnapshot: (bytes) => {
      snapshot = new Uint8Array(bytes)
      return Promise.resolve()
    },
    sources: () => Promise.resolve(folders),
    onSources: () => () => undefined,
    readSourcesConfig: () => Promise.resolve(config),
    writeSourcesConfig: (bytes) => {
      config = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: () => Promise.resolve(folders),
    closeFolder: () => Promise.resolve(folders),
    sourceDefaults: () => Promise.resolve({ machineName: null, roots: [] }),
  }
}

/** The app's reader over these logs. */
export async function app(logs: readonly MadeLog[]) {
  const root = mkdtempSync(join(tmpdir(), 'runs-delivery-'))
  const put = (more: readonly MadeLog[]): void => {
    for (const log of more) {
      const path = join(root, log.runner, log.path)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, log.text)
    }
  }
  mkdirSync(join(root, 'claude'))
  mkdirSync(join(root, 'codex'))
  put(logs)
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
    rmSync(root, { recursive: true, force: true })
  })
  const windowSide = port2 as unknown as Port
  serveBridge(windowSide, services([
    { path: join(root, 'claude'), runner: 'claude_code' },
    { path: join(root, 'codex'), runner: 'codex' },
  ]), () => undefined)
  const client: ReaderClient = readerClient(workerTransport(windowSide))
  const service = runReaderWorker(port1)
  port1.start()
  port2.start()
  await service.idle()
  return {
    root,
    client,
    async add(more: readonly MadeLog[]) {
      put(more)
      await client.rescanSources({ sourceIds: null, mode: 'incremental' })
      await service.idle()
    },
    async ask(goal: DeliveryGoal): Promise<DeliveryView> {
      const reply = await client.getDeliveryView({ goal, asOf: AS_OF })
      if (!reply.ok) throw new Error(JSON.stringify(reply.error))
      expect(overTheWire(reply.value)).toStrictEqual(reply.value)
      return reply.value
    },
  }
}
