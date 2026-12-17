// The progress path of `getRecordView`, end to end through the worker's code, the bridge and
// `readerClient`: a fictional run whose files hold more than `RECORD_PROGRESS_BYTES` sends
// `record-progress` while it opens, and its last event says every byte is read.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, instant } from 'agent-logs'
import type { AbsPath, FileStat } from 'agent-logs'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReaderClient, ReaderEvent } from '../src/reader/api'
import type { ListedEntry, Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { serveBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import { RECORD_PROGRESS_BYTES } from '../src/reader/service'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs', 'claude')
const REPO = '/home/dev/projects/example-app'
const FIRST_PROMPT = 'Add a login form to the example app.'
const ALL = { range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function* filesUnder(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

/** The fictional Claude Code fixture in a temp folder; `pad` characters are added to its first prompt. */
function folderWith(pad: number): string {
  const root = mkdtempSync(join(tmpdir(), 'runs-progress-'))
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true })
  })
  for (const path of filesUnder(FIXTURES)) {
    const to = join(root, relative(FIXTURES, path))
    mkdirSync(dirname(to), { recursive: true })
    const text = readFileSync(path, 'utf8')
    writeFileSync(to, pad > 0 ? text.replace(FIRST_PROMPT, `${FIRST_PROMPT} ${'x'.repeat(pad)}`) : text)
  }
  return root
}

function services(folder: SourceFolder): ReaderHostServices {
  const toStat = (s: { size: number; mtimeMs: number; isDirectory(): boolean }): FileStat => ({ sizeBytes: s.size, mtimeMs: instant(Math.round(s.mtimeMs)), isDirectory: s.isDirectory() })
  let snapshot = new Uint8Array(0)
  let config = new Uint8Array(0)
  return {
    stat: async (path) => {
      try {
        return toStat(await stat(path))
      } catch {
        return null
      }
    },
    list: async (path): Promise<readonly ListedEntry[]> => {
      const entries = await readdir(path, { withFileTypes: true })
      return Promise.all(
        entries.map(async (e) => {
          const s = await stat(join(path, e.name))
          return { name: e.name, isDirectory: s.isDirectory(), sizeBytes: s.size, mtimeMs: Math.round(s.mtimeMs) }
        }),
      )
    },
    read: async (path, offset, length) => {
      const handle = await open(path, 'r')
      try {
        const buffer = new Uint8Array(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    gitCommonDirs: (cwds: readonly AbsPath[]) => Promise.resolve(cwds.map((c) => (c.startsWith(REPO) ? absPath(`${REPO}/.git`) : null))),
    agySummaries: () => Promise.resolve([]),
    readSnapshot: () => Promise.resolve(snapshot.slice()),
    writeSnapshot: (bytes) => {
      snapshot = new Uint8Array(bytes)
      return Promise.resolve()
    },
    sources: () => Promise.resolve([folder]),
    onSources: () => () => undefined,
    readSourcesConfig: () => Promise.resolve(config.slice()),
    writeSourcesConfig: (bytes) => {
      config = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: () => Promise.resolve([folder]),
    closeFolder: () => Promise.resolve([]),
    sourceDefaults: () => Promise.resolve({ machineName: 'devbox', roots: [{ path: folder.path, runner: folder.runner, host: null }] }),
  }
}

async function launched(pad: number): Promise<{ readonly client: ReaderClient; readonly seen: ReaderEvent[]; readonly idle: () => Promise<void> }> {
  const folder: SourceFolder = { path: folderWith(pad), runner: 'claude_code' }
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
  })
  const windowSide = port2 as unknown as Port
  serveBridge(windowSide, services(folder), () => undefined)
  const client = readerClient(workerTransport(windowSide))
  const seen: ReaderEvent[] = []
  const waiters: (() => void)[] = []
  client.subscribe((event) => {
    seen.push(event)
    for (const w of waiters.splice(0)) w()
  })
  const service = runReaderWorker(port1 as unknown as Port)
  port1.start()
  port2.start()
  while (!seen.some((e) => e.kind === 'scan-finished')) await new Promise<void>((r) => waiters.push(r))
  return { client, seen, idle: () => service.idle() }
}

async function rootRun(client: ReaderClient): Promise<string> {
  const index = await client.getIndexView(ALL)
  if (!index.ok) throw new Error(JSON.stringify(index.error))
  const row = index.value.projectGalaxies.flatMap((g) => g.runs.map((r) => r.row)).find((r) => r.subAgentCount > 0)
  if (row === undefined) throw new Error('no run with a sub-agent')
  return row.runId
}

describe('record-progress', () => {
  it('reports progress while a run above the threshold opens, ending with every byte read', async () => {
    const h = await launched(RECORD_PROGRESS_BYTES + 1024 * 1024)
    await h.idle()
    const id = await rootRun(h.client)
    const before = h.seen.length
    const reply = await h.client.getRecordView({ runId: id as never })
    if (!reply.ok) throw new Error(JSON.stringify(reply.error))
    const progress = h.seen.slice(before).flatMap((e) => (e.kind === 'record-progress' ? [e] : []))
    expect(progress.length).toBeGreaterThanOrEqual(2)
    expect(progress.every((e) => e.runId === id && e.bytesTotal > RECORD_PROGRESS_BYTES)).toBe(true)
    expect(progress[0]?.bytesDone ?? Number.NaN).toBeLessThan(progress[0]?.bytesTotal ?? 0)
    const last = progress.at(-1)
    expect(last?.bytesDone).toBe(last?.bytesTotal)
  })

  it('sends no progress for a run below the threshold', async () => {
    const h = await launched(0)
    await h.idle()
    const id = await rootRun(h.client)
    const before = h.seen.length
    const reply = await h.client.getRecordView({ runId: id as never })
    expect(reply.ok).toBe(true)
    expect(h.seen.slice(before).filter((e) => e.kind === 'record-progress')).toHaveLength(0)
  })
})
