// A run whose original log is gone opens from its stored copy, through the reader as the app
// runs it: the worker, the bridge and `readerClient` over the fictional fixture runs in a temp
// folder, with a real copy store on disk beside them.

import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, copyPlanOf, CopyStore, instant, runId, scanIndexSnapshotOf } from 'agent-logs'
import type { RunId } from 'agent-logs'
import { nodeFileAccess, nodeStorageDisk } from 'agent-logs/node'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReaderClient } from '../src/reader/api'
import type { Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { serveBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'

const FIXTURES = fileURLToPath(new URL('../../../packages/agent-logs/fixtures/runs', import.meta.url))
const CLAUDE_RUN = runId('claude_code:00000000-0000-4000-8000-000000000101')
const CODEX_RUN = runId('codex:00000000-0000-4000-8000-0000000000d1')

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function services(folders: readonly SourceFolder[], snapshot: { bytes: Uint8Array }): ReaderHostServices {
  let config = new Uint8Array(0)
  const entryOf = async (path: string) => {
    const s = await stat(path)
    return { sizeBytes: s.size, mtimeMs: instant(Math.round(s.mtimeMs)), isDirectory: s.isDirectory() }
  }
  return {
    stat: (path) => entryOf(path).catch(() => null),
    list: async (path) => Promise.all((await readdir(path)).map(async (name) => ({ name, ...(await entryOf(join(path, name))) }))),
    async read(path, offset, length) {
      const handle = await open(path, 'r')
      try {
        const buffer = new Uint8Array(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    gitCommonDirs: (cwds) => Promise.resolve(cwds.map(() => null)),
    agySummaries: () => Promise.resolve([]),
    readSnapshot: () => Promise.resolve(snapshot.bytes),
    writeSnapshot: (bytes) => {
      snapshot.bytes = new Uint8Array(bytes)
      return Promise.resolve()
    },
    sources: () => Promise.resolve(folders),
    onSources: () => () => undefined,
    readSourcesConfig: () => Promise.resolve(config.slice()),
    writeSourcesConfig: (bytes) => {
      config = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: () => Promise.resolve(folders),
    closeFolder: () => Promise.resolve(folders),
    sourceDefaults: () => Promise.resolve({ machineName: null, roots: [] }),
  }
}

async function app(excludePatterns: readonly string[]) {
  const temp = mkdtempSync(join(tmpdir(), 'runs-stored-'))
  const logs = join(temp, 'logs')
  cpSync(FIXTURES, logs, { recursive: true })
  const storage = absPath(join(temp, 'app-storage'))
  const store = await CopyStore.open(nodeStorageDisk(), storage)
  const snapshot = { bytes: new Uint8Array(0) }
  const folders: readonly SourceFolder[] = [
    { path: join(logs, 'claude'), runner: 'claude_code' },
    { path: join(logs, 'codex'), runner: 'codex' },
  ]
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const wire: unknown[] = []
  const windowSide = port2 as unknown as Port
  windowSide.addEventListener('message', (e) => wire.push(e.data))
  serveBridge(windowSide, services(folders, snapshot), () => undefined)
  const client: ReaderClient = readerClient(workerTransport(windowSide))
  const storageState = { down: false }
  const service = runReaderWorker(port1, undefined, () => (storageState.down ? Promise.reject(new Error('the storage folder is locked')) : Promise.resolve(store)))
  port1.start()
  port2.start()
  await service.idle()
  const rescan = async (): Promise<void> => {
    await client.rescanSources({ sourceIds: null, mode: 'incremental' })
    await service.idle()
  }
  const copy = async (): Promise<void> => {
    const index = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(snapshot.bytes)))
    if (index === null) throw new Error('no snapshot saved')
    const view = await client.getSourcesView({})
    if (!view.ok) throw new Error('no sources')
    await store.copy(nodeFileAccess(), copyPlanOf(index, view.value.sources, [], excludePatterns))
  }
  const slots = (): readonly unknown[] => scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(snapshot.bytes)))?.layout ?? []
  return { client, service, logs, storage, storageState, store, wire, rescan, copy, slots }
}

const stepsOf = async (client: ReaderClient, id: RunId) => {
  const view = await client.getRecordView({ runId: id })
  if (!view.ok) throw new Error(view.error.kind)
  return view.value.firstPage.rows.flatMap((row) => (row.kind === 'step' ? [row.step] : []))
}

describe('a run whose original is gone', () => {
  it('stays in the index and opens in full from the copy, with no stored path on the wire', async () => {
    const a = await app([])
    await a.copy()
    rmSync(join(a.logs, 'claude'), { recursive: true })
    await a.rescan()
    expect(a.service.runCount).toBe(2)
    const steps = await stepsOf(a.client, CLAUDE_RUN)
    expect(steps.length).toBeGreaterThan(0)
    for (const step of steps) {
      const detail = await a.client.getStepDetail({ runId: CLAUDE_RUN, stepId: step.id })
      expect(detail.ok).toBe(true)
    }
    expect(JSON.stringify(a.wire)).not.toContain('app-storage')
  })

  it('keeps its project’s place while the storage folder cannot be read, and comes back after', async () => {
    const a = await app([])
    await a.copy()
    const before = a.slots()
    expect(before).toHaveLength(1)
    // Emptied, not removed: a source folder that is gone holds every place by itself.
    for (const folder of ['claude', 'codex']) {
      rmSync(join(a.logs, folder), { recursive: true })
      mkdirSync(join(a.logs, folder))
    }
    a.storageState.down = true
    await a.rescan()
    expect(a.service.runCount).toBe(0)
    expect(a.slots()).toEqual(before)
    a.storageState.down = false
    await a.rescan()
    expect(a.service.runCount).toBe(2)
    expect(a.slots()).toEqual(before)
  })

  it('is a missing log when there is no copy of it', async () => {
    const a = await app(['codex'])
    await a.copy()
    rmSync(join(a.logs, 'codex'), { recursive: true })
    const view = await a.client.getRecordView({ runId: CODEX_RUN })
    expect(view).toMatchObject({ ok: false, error: { kind: 'log-file-missing', runId: CODEX_RUN } })
  })
})
