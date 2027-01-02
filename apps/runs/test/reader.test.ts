// The reader end to end, short of a real Worker and Tauri: the worker's code
// (`runReaderWorker`), the bridge, the worker transport and `readerClient`, joined by a
// Node `MessageChannel`, over the package's fictional fixture runs copied to a temp folder.
// Only the window's services are stand-ins: Node's fs for Rust, a table for git.

import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FileAccessError, absPath, instant, projectId, scanIndexSnapshotOf } from 'agent-logs'
import type { AbsPath, AgySummaryRow, FileStat, SourceId } from 'agent-logs'
import { nodeStorageDisk } from 'agent-logs/node'
import { afterEach, describe, expect, it } from 'vitest'

import type { ApiError, ReaderClient, ReaderEvent, ReplyMessage, ScanId, Transport } from '../src/reader/api'
import type { ListedEntry, Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { bridgeErrorOf, decodeReadBatch, encodeReadBatch, serveBridge, workerBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import { scanFiles } from '../src/reader/scan-files'
import type { ListingFiles } from '../src/reader/scan-files'
import type { ReaderNote, ReaderService } from '../src/reader/service'
import { INDEX_CHANGED_GAP_MS, PROGRESS_PER_SECOND, Pacer } from '../src/reader/service'
import { sourceOfFolder } from '../src/reader/sources'
import { overTheWire } from '../src/reader/wire'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs')
const REPO = '/home/dev/projects/example-app'
const CODEX_ROOT_ID = '00000000-0000-4000-8000-0000000000d1'
/** Extra one-file Codex runs, so a scan has enough work to pace and to cancel. */
const EXTRA_RUNS = 40

const AGY_ROWS: readonly AgySummaryRow[] = [
  { conversationId: '00000000-0000-4000-8000-0000000000e1', workspaceUris: [`file://${REPO}`], parentConversationId: '', nestingDepth: 0, agentName: '' },
  {
    conversationId: '00000000-0000-4000-8000-0000000000e2',
    workspaceUris: [`file://${REPO}`],
    parentConversationId: '00000000-0000-4000-8000-0000000000e1',
    nestingDepth: 1,
    agentName: 'research',
  },
]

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

/** The fixture runs under a temp folder, plus `EXTRA_RUNS` copies of the Codex root run. */
function corpus(): { readonly root: string; readonly folders: readonly SourceFolder[] } {
  const root = mkdtempSync(join(tmpdir(), 'runs-reader-'))
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true })
  })
  for (const path of filesUnder(FIXTURES)) {
    const to = join(root, relative(FIXTURES, path))
    mkdirSync(dirname(to), { recursive: true })
    writeFileSync(to, readFileSync(path))
  }
  const codexDay = join(root, 'codex', '2026', '11', '20')
  const original = readFileSync(join(codexDay, `rollout-2026-11-20T10-00-00-${CODEX_ROOT_ID}.jsonl`), 'utf8')
  for (let i = 0; i < EXTRA_RUNS; i += 1) {
    const id = `00000000-0000-4000-8000-${(0x1000 + i).toString(16).padStart(12, '0')}`
    writeFileSync(join(codexDay, `rollout-2026-11-20T11-00-00-${id}.jsonl`), original.replaceAll(CODEX_ROOT_ID, id))
  }
  return {
    root,
    folders: [
      { path: join(root, 'claude'), runner: 'claude_code' },
      { path: join(root, 'codex'), runner: 'codex' },
      { path: join(root, 'agy'), runner: 'agy' },
    ],
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface Counted {
  reads: number
  lists: number
  stats: number
}

/** The window's services over Node's fs, with an optional delay per read to stand in for the share. */
function nodeServices(
  folders: readonly SourceFolder[],
  snapshot: { bytes: Uint8Array },
  options: { readonly readDelayMs?: number; readonly writeDelayMs?: number; readonly config?: { bytes: Uint8Array } } = {},
): ReaderHostServices & { readonly counted: Counted; add(folder: SourceFolder): void } {
  const config = options.config ?? { bytes: new Uint8Array(0) }
  const counted: Counted = { reads: 0, lists: 0, stats: 0 }
  let current = [...folders]
  const handlers: ((f: readonly SourceFolder[]) => void)[] = []
  const toStat = (s: { size: number; mtimeMs: number; isDirectory(): boolean }): FileStat => ({
    sizeBytes: s.size,
    mtimeMs: instant(Math.round(s.mtimeMs)),
    isDirectory: s.isDirectory(),
  })
  return {
    counted,
    add(folder) {
      current = [...current, folder]
      for (const h of handlers) h(current)
    },
    async stat(path) {
      counted.stats += 1
      try {
        return toStat(await stat(path))
      } catch {
        return null
      }
    },
    async list(path): Promise<readonly ListedEntry[]> {
      counted.lists += 1
      const entries = await readdir(path, { withFileTypes: true })
      return Promise.all(
        entries.map(async (e) => {
          const s = await stat(join(path, e.name))
          return { name: e.name, isDirectory: s.isDirectory(), sizeBytes: s.size, mtimeMs: Math.round(s.mtimeMs) }
        }),
      )
    },
    async read(path, offset, length) {
      counted.reads += 1
      if (options.readDelayMs !== undefined) await sleep(options.readDelayMs)
      const handle = await open(path, 'r').catch((thrown: unknown) => {
        // Rust names the reason (`ReadError::of_io`), and the scan tells a missing file from a failed read by it.
        throw Object.assign(new Error(String(thrown)), { reason: existsSync(path) ? 'io' : 'not-found' })
      })
      try {
        const buffer = new Uint8Array(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    gitCommonDirs: (cwds: readonly AbsPath[]) => Promise.resolve(cwds.map((c) => (c.startsWith(REPO) ? absPath(`${REPO}/.git`) : null))),
    agySummaries: () => Promise.resolve(AGY_ROWS),
    readSnapshot: () => Promise.resolve(snapshot.bytes.slice()),
    writeSnapshot: async (bytes) => {
      if (options.writeDelayMs !== undefined) await sleep(options.writeDelayMs)
      snapshot.bytes = new Uint8Array(bytes)
    },
    sources: () => Promise.resolve(current),
    onSources: (handler) => {
      handlers.push(handler)
      return () => undefined
    },
    readSourcesConfig: () => Promise.resolve(config.bytes.slice()),
    writeSourcesConfig: (bytes) => {
      config.bytes = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: (path, runner) => {
      if (!current.some((f) => f.path === path)) {
        current = [...current, { path, runner }]
        for (const h of handlers) h(current)
      }
      return Promise.resolve(current)
    },
    closeFolder: (path) => {
      current = current.filter((f) => f.path !== path)
      return Promise.resolve(current)
    },
    sourceDefaults: () => Promise.resolve({ machineName: null, roots: [] }),
  }
}

interface Seen {
  readonly at: number
  readonly event: ReaderEvent
}

interface Harness {
  readonly client: ReaderClient
  readonly service: ReaderService
  readonly seen: Seen[]
  readonly notes: ReaderNote[]
  /** Every message the window received from the worker, as it arrived. */
  readonly wire: unknown[]
  readonly window: Port
  close(): void
  next(kind: ReaderEvent['kind'], after?: number): Promise<Seen>
}

function start(services: ReaderHostServices): Harness {
  const { port1, port2 } = new MessageChannel()
  const workerSide = port1 as unknown as Port
  const windowSide = port2 as unknown as Port
  const close = (): void => {
    port1.close()
    port2.close()
  }
  cleanups.push(close)
  const notes: ReaderNote[] = []
  const seen: Seen[] = []
  const wire: unknown[] = []
  windowSide.addEventListener('message', (e) => wire.push(e.data))
  const storage = mkdtempSync(join(tmpdir(), 'runs-empty-storage-'))
  cleanups.push(() => { rmSync(storage, { recursive: true, force: true }) })
  serveBridge(windowSide, { ...services, storageRoot: () => Promise.resolve(absPath(storage)), storageDisk: nodeStorageDisk() }, (note) => notes.push(note))
  const client = readerClient(workerTransport(windowSide))
  const waiters: (() => void)[] = []
  client.subscribe((event) => {
    seen.push({ at: performance.now(), event })
    for (const w of waiters.splice(0)) w()
  })
  const service = runReaderWorker(workerSide)
  port1.start()
  port2.start()
  return {
    client,
    service,
    seen,
    notes,
    wire,
    window: windowSide,
    close,
    async next(kind, after = 0) {
      for (;;) {
        const found = seen.slice(after).find((s) => s.event.kind === kind)
        if (found !== undefined) return found
        await new Promise<void>((r) => waiters.push(r))
      }
    },
  }
}

/** How many reads each `read-batch` message carried, in the order sent. */
const readBatchSizes = (messages: readonly unknown[]): number[] =>
  messages.flatMap((message) => {
    if (typeof message !== 'object' || message === null || !('request' in message)) return []
    const request: unknown = message.request
    if (typeof request !== 'object' || request === null || !('op' in request) || request.op !== 'read-batch') return []
    return 'requests' in request && Array.isArray(request.requests) ? [request.requests.length] : []
  })

const kinds = (h: Harness): string[] => h.seen.map((s) => s.event.kind)
const finished = (h: Harness): Extract<ReaderEvent, { kind: 'scan-finished' }>[] =>
  h.seen.flatMap((s) => (s.event.kind === 'scan-finished' ? [s.event] : []))

/** The most events of `kind` that fall in any one-second window. */
function perSecond(seen: readonly Seen[], kind: ReaderEvent['kind']): number {
  const times = seen.filter((s) => s.event.kind === kind).map((s) => s.at)
  let most = 0
  for (let i = 0; i < times.length; i += 1) {
    let n = 0
    for (let j = i; j < times.length && (times[j] ?? Infinity) - (times[i] ?? 0) < 1000; j += 1) n += 1
    most = Math.max(most, n)
  }
  return most
}

/** Makes the Codex logs longer than one head read, so assembly goes back to disk and takes long enough to cancel. */
function outgrowHeads(root: string): void {
  for (const path of filesUnder(join(root, 'codex'))) appendFileSync(path, '\n'.repeat(70_000))
}

describe('the reader', () => {
  it('scans on launch with progress, indexes every run, and saves the snapshot', async () => {
    const { folders } = corpus()
    const snapshot = { bytes: new Uint8Array(0) }
    const h = start(nodeServices(folders, snapshot))

    const done = await h.next('scan-finished')
    const started = h.seen.find((s) => s.event.kind === 'scan-started')?.event
    // An empty index makes the launch scan a full one.
    expect(started).toMatchObject({ kind: 'scan-started', mode: 'full' })
    expect(done.event).toMatchObject({ kind: 'scan-finished', outcome: 'done' })
    expect(kinds(h)).toContain('scan-progress')
    expect(kinds(h)).toContain('index-changed')
    expect(kinds(h).at(-1)).toBe('scan-finished')

    // The fixtures hold three root runs; each extra Codex copy is one more.
    expect(h.service.runCount).toBe(3 + EXTRA_RUNS)
    expect(snapshot.bytes.length).toBeGreaterThan(0)
    await sleep(10)
    expect(h.notes.find((n) => n.kind === 'snapshot-loaded')).toMatchObject({ state: 'none' })
    const saved = h.notes.find((n) => n.kind === 'snapshot-saved')
    expect(saved).toMatchObject({ runs: 3 + EXTRA_RUNS, bytes: snapshot.bytes.length })
    const settled = h.notes.find((n) => n.kind === 'scan-settled')
    expect(settled).toMatchObject({ outcome: 'done', runs: 3 + EXTRA_RUNS, changedRuns: 3 + EXTRA_RUNS, removedRuns: 0 })
    // The view's counts ride along: every file read, and stats served from listings.
    expect(settled?.kind === 'scan-settled' ? settled.io : {}).toMatchObject({ statsFromListings: expect.any(Number) as number })
    expect(settled?.kind === 'scan-settled' ? (settled.io['reads'] ?? 0) : 0).toBeGreaterThan(3 + EXTRA_RUNS)
    // Reads travel together, not one to a message.
    const batches = readBatchSizes(h.wire)
    expect(Math.max(0, ...batches)).toBeGreaterThan(1)
    expect(Math.max(0, ...batches)).toBeLessThanOrEqual(32)
  })

  it('sends at most 32 reads in one message', async () => {
    const sent: unknown[] = []
    const bridge = workerBridge({
      postMessage: (message) => {
        sent.push(message)
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })
    // No window answers, so none of these reads settles.
    for (let i = 0; i < 100; i += 1) void bridge.read(absPath(`/home/dev/logs/${String(i)}.jsonl`), 0, 16)
    await sleep(10)

    expect(readBatchSizes(sent)).toEqual([32, 32, 32, 4])
  })

  /** A bridge and its window half, joined directly. */
  function joined(services: Partial<ReaderHostServices>) {
    type Handler = Parameters<Port['addEventListener']>[1]
    const handlers: { worker: Handler[]; window: Handler[] } = { worker: [], window: [] }
    const port = (to: 'worker' | 'window', own: 'worker' | 'window'): Port => ({
      postMessage: (message) => {
        const data: unknown = structuredClone(message)
        setTimeout(() => {
          for (const handler of handlers[to]) handler({ data })
        }, 0)
      },
      addEventListener: (_type, handler) => handlers[own].push(handler),
      removeEventListener: () => undefined,
    })
    serveBridge(port('worker', 'window'), { onSources: () => () => undefined, ...services } as ReaderHostServices)
    return workerBridge(port('window', 'worker'))
  }

  it('a read that fails in a batch fails alone, with its own reason, and nothing is asked for twice', async () => {
    const asked: string[] = []
    const files = scanFiles(joined({
      read: (path) => {
        asked.push(path)
        if (path.endsWith('gone.jsonl')) return Promise.reject(FileAccessError.notFound(path))
        return Promise.resolve(new TextEncoder().encode(path.slice(-7)))
      },
    }))
    const of = (name: string) => files.readRange(absPath(`/home/dev/logs/${name}.jsonl`), 0, 64)
    const [a, gone, b] = await Promise.allSettled([of('a'), of('gone'), of('b')])

    expect(a).toMatchObject({ status: 'fulfilled', value: new TextEncoder().encode('a.jsonl') })
    expect(b).toMatchObject({ status: 'fulfilled', value: new TextEncoder().encode('b.jsonl') })
    expect(gone).toMatchObject({ status: 'rejected', reason: { reason: 'not-found', path: '/home/dev/logs/gone.jsonl' } })
    expect(asked).toHaveLength(3)
    expect(files.counts.failedBatches).toBe(0)
  })

  it('a batch that fails whole is read one at a time, and the scan reports how many did', async () => {
    const { folders } = corpus()
    let failing = 2
    const services = nodeServices(folders, { bytes: new Uint8Array(0) })
    const h = start({
      ...services,
      readBatch: async (requests) => {
        if (failing > 0) {
          failing -= 1
          throw new Error('the reader task stopped')
        }
        return encodeReadBatch(await Promise.all(requests.map((r) =>
          services.read(absPath(r.path), r.offset, r.length).catch((thrown: unknown) => bridgeErrorOf(thrown, r.path)))))
      },
    })
    expect((await h.next('scan-finished')).event).toMatchObject({ outcome: 'done' })
    expect(h.service.runCount).toBe(3 + EXTRA_RUNS)
    await sleep(10)
    const settled = h.notes.find((n) => n.kind === 'scan-settled')
    expect(settled?.kind === 'scan-settled' ? settled.io['failedBatches'] : null).toBe(2)
  })

  it('reads the rows Rust writes, and refuses a reply that does not fit what was asked', () => {
    const asked = [{ path: '/home/dev/a.jsonl', offset: 0, length: 3 }, { path: '/home/dev/b.jsonl', offset: 0, length: 3 }]
    const error = new TextEncoder().encode('{"reason":"permission-denied","message":"outside the source folders"}')
    const rust = new Uint8Array([0, 2, 0, 0, 0, 104, 105, 1, error.length, 0, 0, 0, ...error])
    expect(decodeReadBatch(rust, asked)).toEqual([
      new Uint8Array([104, 105]),
      { reason: 'permission-denied', path: '/home/dev/b.jsonl', message: 'outside the source folders' },
    ])
    expect(() => decodeReadBatch(rust.slice(0, -1), asked)).toThrow('Invalid')
    expect(() => decodeReadBatch(rust.slice(0, 7), asked)).toThrow('Incomplete')
    expect(() => decodeReadBatch(rust, asked.slice(0, 1))).toThrow('Trailing')
    expect(() => decodeReadBatch(new Uint8Array([0, 4, 0, 0, 0, 1, 2, 3, 4]), asked.slice(0, 1))).toThrow('Invalid')
  })

  it('sends progress while the reader is too busy for its timers, still ten a second at most', async () => {
    let now = 1000
    const sent: number[] = []
    const pacer = new Pacer(100, () => now, (p) => sent.push(p.runsIndexed), 950)
    const push = (runsIndexed: number): void => {
      pacer.push({ sourceId: 'src-1' as SourceId, filesDone: 9, filesTotal: 9, bytesDone: 0, bytesTotal: 9, runsIndexed })
    }
    // No timer can fire between these: nothing here is awaited.
    for (let run = 1; run <= 10; run += 1) {
      push(run)
      now += 50
    }
    expect(sent).toEqual([2, 4, 6, 8, 10])
    push(11)
    await pacer.drain()
    expect(sent).toEqual([2, 4, 6, 8, 10, 11])
  })

  it('paces progress to ten a second and index-changed to one a second during a first scan', async () => {
    const { folders } = corpus()
    // Keep the scan active across a tick even when run plans are assembled concurrently.
    const h = start(nodeServices(folders, { bytes: new Uint8Array(0) }, { readDelayMs: 400 }))
    await h.next('scan-finished')

    const progress = h.seen.filter((s) => s.event.kind === 'scan-progress')
    expect(progress.length).toBeGreaterThan(5)
    expect(perSecond(h.seen, 'scan-progress')).toBeLessThanOrEqual(PROGRESS_PER_SECOND)

    // Every index-changed, the last one at the scan's end included, keeps a second from the one before.
    const changes = h.seen.filter((s) => s.event.kind === 'index-changed')
    expect(changes.length).toBeGreaterThan(1)
    for (let i = 1; i < changes.length; i += 1) {
      expect((changes[i]?.at ?? 0) - (changes[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(INDEX_CHANGED_GAP_MS - 50)
    }
    const versions = changes.map((s) => (s.event.kind === 'index-changed' ? s.event.indexVersion : 0))
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
  }, 20_000)

  it('reopens the centers shown by the Index when the window closes during the first scan', async () => {
    const { folders, root } = corpus()
    const snapshot = { bytes: new Uint8Array(0) }
    const config = { bytes: new Uint8Array(0) }
    const services = nodeServices(folders, snapshot, { config, writeDelayMs: 80 })
    const claude = join(root, 'claude')
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const first = start({
      ...services,
      read: (path, offset, length) => path.startsWith(claude)
        ? services.read(path, offset, length)
        : gate.then(() => services.read(path, offset, length)),
    })
    const request = {
      range: 'all', brush: null, asOf: instant(0), timeZone: 'UTC', hiddenSourceLabels: [], filters: [],
    } as const
    const centers = async (h: Harness): Promise<Record<string, { x: number; y: number }>> => {
      const reply = await h.client.getIndexView(request)
      if (!reply.ok) throw new Error(JSON.stringify(reply.error))
      return Object.fromEntries(reply.value.projectGalaxies.map(({ project }) => [project.id, project.galaxyCenter]))
    }

    let shown: Awaited<ReturnType<typeof centers>>
    let atClose: { snapshot: Uint8Array; config: Uint8Array }
    try {
      await first.next('index-changed')
      shown = await centers(first)
      expect(Object.keys(shown).length).toBeGreaterThan(0)
      expect(finished(first)).toEqual([])
      expect(first.service.runCount).toBeLessThan(3 + EXTRA_RUNS)
      // A real close discards the worker. Keep only the bytes already written
      // before letting this in-process worker finish for test cleanup.
      atClose = { snapshot: snapshot.bytes.slice(), config: config.bytes.slice() }
    } finally {
      release()
      await first.service.idle()
      first.close()
    }

    const saved = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(atClose.snapshot) || 'null'))
    const savedCenters = Object.fromEntries((saved?.layout ?? []).map(({ projectId, x, y }) => [projectId, { x, y }]))
    expect(savedCenters).toEqual(shown)
    const reopened = start(nodeServices(folders, { bytes: atClose.snapshot }, { config: { bytes: atClose.config } }))
    expect(await centers(reopened)).toMatchObject(shown)
    await reopened.next('scan-finished')
    expect(reopened.service.runCount).toBe(3 + EXTRA_RUNS)
    expect(await centers(reopened)).toMatchObject(shown)
  })

  it('publishes a saved partial Index while one source keeps adding projects during writes', async () => {
    const { root } = corpus()
    const folder = { path: join(root, 'projects'), runner: 'codex' } as const
    const day = join(folder.path, '2026', '11', '20')
    mkdirSync(day, { recursive: true })
    const fixture = readFileSync(join(FIXTURES, 'codex', '2026', '11', '20', `rollout-2026-11-20T10-00-00-${CODEX_ROOT_ID}.jsonl`), 'utf8')
    const largeRun = fixture.replace('Add a retry to the fetch helper.', 'x'.repeat(96_000))
    const total = 400
    for (let i = 0; i < total; i += 1) {
      const id = `00000000-0000-4000-8000-${(0x1000 + i).toString(16).padStart(12, '0')}`
      const log = largeRun.replaceAll(CODEX_ROOT_ID, id).replaceAll(REPO, `/home/dev/project-${String(i)}/worktree`)
      writeFileSync(join(day, `rollout-2026-11-20T10-00-00-${id}.jsonl`), log)
    }

    const snapshot = { bytes: new Uint8Array(0) }
    // A write can outlast one refresh, even before the scan reaches its final save.
    const services = nodeServices([folder], snapshot, { readDelayMs: 100, writeDelayMs: INDEX_CHANGED_GAP_MS + 200 })
    let arrivalsDuringWrite = false
    const h = start({
      ...services,
      async writeSnapshot(bytes) {
        const runsAtStart = h.service.runCount
        await services.writeSnapshot(bytes)
        if (runsAtStart > 0 && h.service.runCount > runsAtStart) arrivalsDuringWrite = true
      },
    })
    const request = {
      range: 'all', brush: null, asOf: instant(Date.now()), timeZone: 'UTC', hiddenSourceLabels: [], filters: [],
    } as const
    let inFlight: AbortController | undefined
    const ask = () => {
      inFlight?.abort()
      const controller = new AbortController()
      inFlight = controller
      return h.client.getIndexView(request, { signal: controller.signal }).then((reply) => {
        if (controller.signal.aborted) return
        return { reply, runs: h.service.runCount, bytes: snapshot.bytes }
      })
    }
    const replies = [ask()]
    const stop = h.client.subscribe((event) => {
      if (event.kind === 'index-changed' || event.kind === 'scan-finished') replies.push(ask())
    })
    try {
      await h.next('scan-finished')
      const counts: number[] = []
      let partialDuringScan = false
      for (const result of await Promise.all(replies)) {
        if (result === undefined) continue
        const { reply, runs, bytes } = result
        if (!reply.ok) throw new Error(JSON.stringify(reply.error))
        const galaxies = reply.value.projectGalaxies
        counts.push(galaxies.length)
        if (galaxies.length > 0 && galaxies.length < total && runs < total) partialDuringScan = true
        const saved = bytes.length === 0 ? null : scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(bytes)))
        const centers = new Map((saved?.layout ?? []).map(({ projectId, x, y }) => [projectId, { x, y }]))
        for (const { project } of galaxies) expect(centers.get(project.id)).toEqual(project.galaxyCenter)
      }
      expect(arrivalsDuringWrite).toBe(true)
      expect(partialDuringScan, `Index replies showed ${counts.join(', ')} projects`).toBe(true)
      expect(counts.at(-1)).toBe(total)
    } finally {
      stop()
      inFlight?.abort()
    }
  })

  it('loads the snapshot on relaunch, and a launch rescan with nothing new reads nothing and changes nothing', async () => {
    const { folders } = corpus()
    const snapshot = { bytes: new Uint8Array(0) }
    const first = start(nodeServices(folders, snapshot))
    await first.next('scan-finished')
    const saved = snapshot.bytes

    const services = nodeServices(folders, snapshot)
    const t0 = performance.now()
    const h = start(services)
    const done = await h.next('scan-finished')
    expect(h.seen[0]?.event).toMatchObject({ kind: 'scan-started', mode: 'incremental' })
    expect(done.event).toMatchObject({ outcome: 'done' })
    expect(done.at - t0).toBeLessThan(1000)
    expect(kinds(h)).not.toContain('index-changed')
    expect(services.counted.reads).toBe(0)
    // Every file's stat came from its folder listing, except the two agy transcripts: the walk
    // finds each at a fixed path inside its conversation folder and stats it without a listing.
    // The third is agy's history.jsonl, asked for because a session's folders can change there.
    // Then one per source, to see that its root is still there.
    expect(services.counted.stats).toBe(3 + folders.length)
    expect(h.service.runCount).toBe(3 + EXTRA_RUNS)
    expect(snapshot.bytes).toBe(saved)
    await sleep(10)
    expect(h.notes.find((n) => n.kind === 'snapshot-loaded')).toMatchObject({ state: 'loaded', runs: 3 + EXTRA_RUNS })
    expect(h.notes.some((n) => n.kind === 'snapshot-saved')).toBe(false)
  })

  it('saves a completed Git recheck when the project stays the same', async () => {
    const { folders } = corpus()
    const snapshot = { bytes: new Uint8Array(0) }
    await start({
      ...nodeServices(folders, snapshot),
      gitCommonDirs: (cwds) => Promise.resolve(cwds.map(() => null)),
    }).next('scan-finished')
    const before = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(snapshot.bytes)))
    if (before === null) throw new Error('the scan did not save a snapshot')
    const cwd = absPath(REPO)
    snapshot.bytes = new TextEncoder().encode(JSON.stringify({ ...before, pendingGitCwds: [cwd] }))

    const services = nodeServices(folders, snapshot)
    const asked: AbsPath[] = []
    const h = start({
      ...services,
      gitCommonDirs: (cwds) => {
        asked.push(...cwds)
        return Promise.resolve(cwds.map(() => null))
      },
    })
    const done = await h.next('scan-finished')
    expect(done.event).toMatchObject({ outcome: 'done' })
    expect(asked).toContain(cwd)
    expect(kinds(h)).not.toContain('index-changed')
    expect(services.counted.reads).toBe(0)
    expect(snapshot.bytes.byteLength).toBeGreaterThan(0)
    const after = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(snapshot.bytes)))
    expect(after).toMatchObject({ projects: before.projects, entries: before.entries })
    expect(after?.pendingGitCwds).toBeUndefined()
  })

  it('reads only a run that grew, and reports just that run', async () => {
    const { root, folders } = corpus()
    const snapshot = { bytes: new Uint8Array(0) }
    await start(nodeServices(folders, snapshot)).next('scan-finished')

    const grown = join(root, 'codex', '2026', '11', '20', `rollout-2026-11-20T11-00-00-00000000-0000-4000-8000-${(0x1000).toString(16).padStart(12, '0')}.jsonl`)
    const lines = readFileSync(grown, 'utf8').trimEnd().split('\n')
    writeFileSync(grown, `${lines.join('\n')}\n${lines.at(-1) ?? ''}\n`)

    const services = nodeServices(folders, snapshot)
    const h = start(services)
    await h.next('scan-finished')
    const changed = h.seen.find((s) => s.event.kind === 'index-changed')?.event
    expect(changed).toMatchObject({ kind: 'index-changed', runIds: ['codex:00000000-0000-4000-8000-000000001000'] })
    expect(services.counted.reads).toBeGreaterThan(0)
    expect(services.counted.reads).toBeLessThan(5)
  })

  it('joins a second rescanSources to the running scan and returns the same ticket', async () => {
    const { folders } = corpus()
    const h = start(nodeServices(folders, { bytes: new Uint8Array(0) }, { readDelayMs: 5 }))
    await h.next('scan-started')
    const a = await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
    const b = await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect(b.value).toEqual(a.value)
    expect(a.meta.scanning).toBe(true)
    const status = await h.client.getScanStatus({})
    expect(status.ok && status.value?.scanId).toBe(a.value.scanId)
    await h.next('scan-finished')
    await sleep(50)
    // Joining starts no second scan.
    expect(finished(h)).toHaveLength(1)
    const after = await h.client.getScanStatus({})
    expect(after).toMatchObject({ ok: true, value: null })
  }, 20_000)

  it('cancelScan stops reading within 200 ms, and the index keeps what it finished', async () => {
    const { folders, root } = corpus()
    outgrowHeads(root)
    const snapshot = { bytes: new Uint8Array(0) }
    const services = nodeServices(folders, snapshot, { readDelayMs: 100 })
    const h = start(services)
    const started = await h.next('scan-started')
    const id = started.event.kind === 'scan-started' ? started.event.scanId : ('' as ScanId)
    // Let some runs land first.
    for (;;) {
      await h.next('scan-progress', h.seen.length)
      const runs = h.seen.flatMap((s) => (s.event.kind === 'scan-progress' ? [s.event.progress.runsIndexed] : []))
      if (runs.reduce((a, b) => Math.max(a, b), 0) >= 5) break
    }

    const t0 = performance.now()
    const reply = await h.client.cancelScan({ scanId: id })
    const stopMs = performance.now() - t0
    expect(reply).toMatchObject({ ok: true, value: { cancelled: true } })
    expect(stopMs).toBeLessThan(200)
    const readsAtStop = services.counted.reads
    await sleep(300)
    expect(services.counted.reads).toBe(readsAtStop)

    const end = await h.next('scan-finished')
    expect(end.event).toMatchObject({ outcome: 'cancelled' })
    const kept = h.service.runCount
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(3 + EXTRA_RUNS)
    await sleep(10)
    expect(h.notes.find((n) => n.kind === 'snapshot-saved')).toMatchObject({ runs: kept })
    const settled = h.notes.find((n) => n.kind === 'scan-settled')
    expect(settled).toMatchObject({ outcome: 'cancelled', runs: kept })
    expect(settled?.kind === 'scan-settled' ? settled.stopMs : 999).toBeLessThan(200)

    // The next launch picks up from what the cancelled scan kept.
    const again = start(nodeServices(folders, snapshot))
    await again.next('scan-finished')
    expect(again.service.runCount).toBe(3 + EXTRA_RUNS)
  }, 20_000)

  it('sends index-changed when a price reread is cancelled partway', async () => {
    const { root, folders } = corpus()
    const codex = folders.filter((folder) => folder.runner === 'codex')
    outgrowHeads(root)
    const snapshot = { bytes: new Uint8Array(0) }
    const first = start(nodeServices(codex, snapshot))
    await first.next('scan-finished')
    // The old snapshot retains the run rows but needs a scan for per-call pricing data.
    const saved = JSON.parse(new TextDecoder().decode(snapshot.bytes)) as object
    snapshot.bytes = new TextEncoder().encode(JSON.stringify({ ...saved, format: 12, pricesVersion: '2026-12-11' }))

    const h = start(nodeServices(codex, snapshot, { readDelayMs: 150 }))
    const started = await h.next('scan-started')
    const id = started.event.kind === 'scan-started' ? started.event.scanId : ('' as ScanId)
    // Let some rereads land before cancelling the migration scan.
    while (!h.seen.some((s) => s.event.kind === 'scan-progress' && s.event.progress.bytesDone > (s.event.progress.bytesTotal ?? Infinity) / 4)) {
      await h.next('scan-progress', h.seen.length)
    }
    expect(await h.client.cancelScan({ scanId: id })).toMatchObject({ ok: true, value: { cancelled: true } })
    expect((await h.next('scan-finished')).event).toMatchObject({ outcome: 'cancelled' })

    const after = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(snapshot.bytes)))
    const costs = (after?.entries ?? []).filter((e) => e.runner === 'codex').map((e) => e.costEstimate.kind)
    expect(costs).toContain('priced')
    expect(costs).toContain('unmeasured')
    expect(h.seen.find((s) => s.event.kind === 'index-changed')?.event).toMatchObject({ projectIds: 'all', runIds: 'all' })
  }, 20_000)

  it('a full rescan of no sources, or of one, keeps the other sources\' runs', async () => {
    const { folders } = corpus()
    const snapshot = { bytes: new Uint8Array(0) }
    await start(nodeServices(folders, snapshot)).next('scan-finished')

    const h = start(nodeServices(folders, snapshot))
    await h.next('scan-finished')
    const before = h.seen.length
    const none = await h.client.rescanSources({ sourceIds: [], mode: 'full' })
    expect(none).toMatchObject({ ok: true, value: { sourceIds: [] } })
    await h.next('scan-finished', before)
    expect(h.service.runCount).toBe(3 + EXTRA_RUNS)

    const codex = folders.find((f) => f.runner === 'codex')
    if (codex === undefined) throw new Error('no codex folder')
    const from = h.seen.length
    await h.client.rescanSources({ sourceIds: [sourceOfFolder(codex).id], mode: 'full' })
    await h.next('scan-finished', from)
    expect(h.service.runCount).toBe(3 + EXTRA_RUNS)
    // A full scan forgets its sources' runs first, so it tells the screens everything changed.
    expect(h.seen.slice(from).find((s) => s.event.kind === 'index-changed')?.event).toMatchObject({ projectIds: 'all', runIds: 'all' })
  })

  it('a rescan sent after a cancel starts a new scan, not the cancelled one', async () => {
    const { folders, root } = corpus()
    outgrowHeads(root)
    // A slow save keeps the cancelled scan ending while the rescan arrives, as a large snapshot does.
    const h = start(nodeServices(folders, { bytes: new Uint8Array(0) }, { readDelayMs: 200, writeDelayMs: 500 }))
    const started = await h.next('scan-started')
    const first = started.event.kind === 'scan-started' ? started.event.scanId : ('' as ScanId)
    await h.next('index-changed')
    expect(await h.client.cancelScan({ scanId: first })).toMatchObject({ ok: true, value: { cancelled: true } })
    const again = await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
    expect(again.ok && again.value.scanId).not.toBe(first)
    const finishedFirst = await h.next('scan-finished')
    expect(finishedFirst.event).toMatchObject({ scanId: first, outcome: 'cancelled' })
    const second = await h.next('scan-started', h.seen.indexOf(finishedFirst))
    expect(second.event).toMatchObject({ scanId: again.ok ? again.value.scanId : '' })
    await h.next('scan-finished', h.seen.indexOf(second))
    expect(h.service.runCount).toBe(3 + EXTRA_RUNS)
  }, 20_000)

  it('scans a folder added while it runs, on its own', async () => {
    const { folders } = corpus()
    const [claude, codex, agy] = folders
    if (claude === undefined || codex === undefined || agy === undefined) throw new Error('three folders')
    const services = nodeServices([claude], { bytes: new Uint8Array(0) })
    const h = start(services)
    await h.next('scan-finished')
    const before = h.service.runCount
    services.add(codex)
    services.add(agy)
    const second = await h.next('scan-started', h.seen.length)
    // The two folders added together scan as one.
    expect(second.event).toMatchObject({ kind: 'scan-started', sourceIds: [sourceOfFolder(codex).id, sourceOfFolder(agy).id] })
    await h.next('scan-finished', h.seen.indexOf(second))
    expect(h.service.runCount).toBeGreaterThan(before)
  })
})

describe('the wire', () => {
  it('every reply and event survives JSON.stringify unchanged', async () => {
    const { folders } = corpus()
    const h = start(nodeServices(folders, { bytes: new Uint8Array(0) }, { readDelayMs: 2 }))
    await h.next('scan-started')
    await h.client.getScanStatus({})
    const ticket = await h.client.rescanSources({ sourceIds: null, mode: 'full' })
    await h.client.rescanSources({ sourceIds: ['nowhere' as SourceId], mode: 'incremental' })
    await h.next('scan-finished')
    await h.client.getScanStatus({})
    if (ticket.ok) await h.client.cancelScan({ scanId: ticket.value.scanId })
    await h.client.getIndexView({ range: '7d', brush: null, asOf: instant(0), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
    // The fixtures' runs all start in 2026.
    const periodB = { start: instant(Date.parse('2026-01-01T00:00:00Z')), end: instant(Date.parse('2027-01-01T00:00:00Z')) }
    const compare = { scope: 'all', periodA: null, periodB, asOf: instant(0), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const
    const compared = await h.client.getCompareView(compare)
    expect(compared.ok ? compared.value.summaryB.runCount : compared.error).toBe(3 + EXTRA_RUNS)
    expect(JSON.stringify(compared)).not.toContain('.jsonl')
    const nowhere = await h.client.getCompareView({ ...compare, scope: projectId('/home/dev/projects/nowhere') })
    expect(nowhere).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'project' } })

    // The project calls answer over the same wire: the Index's own project, then three refusals.
    const scope = { asOf: instant(Date.parse('2027-01-01T00:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const
    const index = await h.client.getIndexView({ ...scope, range: 'all', brush: null })
    const galaxy = index.ok ? index.value.projectGalaxies[0] : undefined
    if (galaxy === undefined) throw new Error('the corpus has no project')
    const shown = await h.client.getProjectView({ ...scope, projectId: galaxy.project.id, range: 'all' })
    expect(shown.ok ? [shown.value.totals.runCount, shown.value.runs.length] : shown.error).toEqual([galaxy.visibleRuns, galaxy.totalRuns])
    const trended = await h.client.getProjectTrends({ ...scope, projectId: galaxy.project.id, range: 'all', granularity: 'week', splitBy: 'model' })
    expect(trended.ok ? trended.value.buckets.reduce((n, b) => n + b.runCount, 0) : trended.error).toBe(galaxy.visibleRuns)
    // A run's row is the Index's row: no per-file lists. The trends hold run ids only.
    expect(JSON.stringify(shown)).not.toContain('fileFingerprints')
    expect(JSON.stringify(trended)).not.toContain('.jsonl')
    const unknown = projectId('/home/dev/projects/nowhere')
    expect(await h.client.getProjectView({ ...scope, projectId: unknown, range: '7d' })).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'project', id: unknown } })
    expect(await h.client.getProjectTrends({ ...scope, projectId: unknown, range: '7d', granularity: 'day', splitBy: 'source' })).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'project' } })
    expect(await h.client.getProjectView({ ...scope, projectId: galaxy.project.id, range: '7d', timeZone: 'Mars/Olympus' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'timeZone' } })

    const answers = h.wire.filter((m) => typeof m === 'object' && m !== null && ('event' in m || 'ok' in m) && !('bridgeReply' in m))
    expect(answers.length).toBeGreaterThan(10)
    for (const message of answers) expect(overTheWire(message)).toStrictEqual(message)
  }, 20_000)

  it('turns a brand that fails its check into invalid-request, not a throw', async () => {
    const h = start(nodeServices([], { bytes: new Uint8Array(0) }))
    const error = async (reply: Promise<{ readonly ok: boolean; readonly error?: ApiError }>): Promise<ApiError | undefined> => (await reply).error

    expect(await error(h.client.rescanSources({ sourceIds: [' padded ' as SourceId], mode: 'incremental' }))).toMatchObject({
      kind: 'invalid-request',
      field: 'sourceIds[0]',
    })
    expect(await error(h.client.rescanSources({ sourceIds: ['' as SourceId], mode: 'incremental' }))).toMatchObject({
      kind: 'invalid-request',
      field: 'sourceIds[0]',
    })
    expect(await error(h.client.cancelScan({ scanId: '' as ScanId }))).toMatchObject({ kind: 'invalid-request', field: 'scanId' })
    expect(await error(h.client.cancelScan({ scanId: 'scan-1 ' as ScanId }))).toMatchObject({ kind: 'invalid-request', field: 'scanId' })
    expect(
      await error(h.client.rescanSources({ sourceIds: null, mode: 'sometimes' as 'full' })),
    ).toMatchObject({ kind: 'invalid-request', field: 'mode' })
    expect(await error(h.client.getScanStatus({ extra: 1 } as unknown as Record<string, never>))).toMatchObject({
      kind: 'invalid-request',
      field: 'params',
    })
    expect(await error(h.client.rescanSources({ sourceIds: ['nowhere' as SourceId], mode: 'incremental' }))).toEqual({
      kind: 'not-found',
      what: 'source',
      id: 'nowhere',
    })
    expect(await error(h.client.cancelScan({ scanId: 'scan-0' as ScanId }))).toEqual({ kind: 'not-found', what: 'scan', id: 'scan-0' })

    // A call name the reader does not know, sent raw.
    const replies: ReplyMessage[] = []
    h.window.addEventListener('message', (e) => {
      const d = e.data as ReplyMessage
      if (d.id === 999) replies.push(d)
    })
    h.window.postMessage({ id: 999, call: 'dropTables', params: {} }, [])
    await sleep(50)
    expect(replies[0]).toMatchObject({ id: 999, ok: false, error: { kind: 'invalid-request', field: 'call' } })
  })
})

describe('readerClient', () => {
  it('sends a CancelMessage on abort and settles the call as cancelled', async () => {
    const sent: unknown[] = []
    let deliver: (m: ReplyMessage) => void = () => undefined
    const transport: Transport = {
      send: (m) => sent.push(m),
      onMessage: (handler) => {
        deliver = handler
        return () => undefined
      },
    }
    const client = readerClient(transport)
    const controller = new AbortController()
    const pending = client.getScanStatus({}, { signal: controller.signal })
    controller.abort()
    expect(await pending).toEqual({ ok: false, error: { kind: 'cancelled' } })
    expect(sent).toEqual([
      { id: 1, call: 'getScanStatus', params: {} },
      { id: 1, cancel: true },
    ])
    // A late reply for the cancelled call is dropped; the next call gets its own id.
    deliver({ id: 1, ok: true, result: null, meta: { indexVersion: 0, scanning: false, elapsed: 0 as never } })
    const next = client.getScanStatus({})
    deliver({ id: 2, ok: true, result: null, meta: { indexVersion: 3, scanning: false, elapsed: 0 as never } })
    expect(await next).toMatchObject({ ok: true, value: null, meta: { indexVersion: 3 } })
  })
})

describe('scanFiles', () => {
  it('answers stat from the folder listing, and lists only the folders asked for', async () => {
    const tree: Readonly<Record<string, readonly ListedEntry[]>> = {
      '/r': [{ name: 'a', isDirectory: true, sizeBytes: 0, mtimeMs: 1 }, { name: 'x.jsonl', isDirectory: false, sizeBytes: 7, mtimeMs: 9 }],
      '/r/a': [{ name: 'b', isDirectory: true, sizeBytes: 0, mtimeMs: 1 }],
      '/r/a/b': [],
    }
    const asked: string[] = []
    const inner: ListingFiles = {
      stat: () => Promise.resolve(null),
      list: (p) => {
        asked.push(p)
        return Promise.resolve(tree[p] ?? [])
      },
      read: () => Promise.resolve(new Uint8Array(0)),
    }
    const files = scanFiles(inner)
    expect(await files.list(absPath('/r'))).toEqual([
      { name: 'a', isDirectory: true },
      { name: 'x.jsonl', isDirectory: false },
    ])
    expect(asked).toEqual(['/r'])
    expect(await files.stat(absPath('/r/x.jsonl'))).toEqual({ sizeBytes: 7, mtimeMs: 9, isDirectory: false })
    await files.list(absPath('/r/a'))
    expect(files.counts).toMatchObject({ listings: 2, statsFromListings: 1, stats: 0 })
    // Used once: a second stat asks again.
    expect(await files.stat(absPath('/r/x.jsonl'))).toBeNull()
  })

  /** Five logs in one folder, the first 3 MB long; records each read the view sends on. */
  function logsFolder(): { inner: ListingFiles; reads: string[] } {
    const reads: string[] = []
    const entries: ListedEntry[] = ['a', 'b', 'c', 'd', 'e'].map((n, i) => ({
      name: `${n}.jsonl`,
      isDirectory: false,
      sizeBytes: i === 0 ? 3 * 1024 * 1024 : 1000,
      mtimeMs: 1,
    }))
    const inner: ListingFiles = {
      stat: () => Promise.resolve(null),
      list: () => Promise.resolve(entries),
      read: (p, offset, length) => {
        reads.push(`${p.slice(-7)}@${String(offset)}+${String(length)}`)
        return Promise.resolve(new Uint8Array(1))
      },
    }
    return { inner, reads }
  }

  it("reads a sub-agent's meta file ahead with its log", async () => {
    const reads: string[] = []
    const entries: ListedEntry[] = [
      { name: 'agent-a1.jsonl', isDirectory: false, sizeBytes: 9000, mtimeMs: 1 },
      { name: 'agent-a1.meta.json', isDirectory: false, sizeBytes: 60, mtimeMs: 1 },
      { name: 'agent-a2.jsonl', isDirectory: false, sizeBytes: 9000, mtimeMs: 1 },
      { name: 'agent-a2.meta.json', isDirectory: false, sizeBytes: 70, mtimeMs: 1 },
    ]
    const inner: ListingFiles = {
      stat: () => Promise.resolve(null),
      list: () => Promise.resolve(entries),
      read: (p, offset, length) => {
        reads.push(`${p.split('/').at(-1) ?? ''}@${String(offset)}+${String(length)}`)
        return Promise.resolve(new Uint8Array(1))
      },
    }
    const files = scanFiles(inner, { metaWithLog: true })
    await files.list(absPath('/s'))
    await files.readRange(absPath('/s/agent-a1.jsonl'), 0, 65536)
    expect(reads).toEqual(['agent-a1.jsonl@0+65536', 'agent-a1.meta.json@0+60'])
    // The head's own read of each meta file is served from that.
    await files.readRange(absPath('/s/agent-a1.meta.json'), 0, 60)
    await files.readRange(absPath('/s/agent-a2.jsonl'), 0, 65536)
    await files.readRange(absPath('/s/agent-a2.meta.json'), 0, 70)
    expect(reads).toHaveLength(4)
  })

  it('reads the next chunk of a file read through in order, but not past its end', async () => {
    const { inner, reads } = logsFolder()
    const files = scanFiles(inner)
    await files.list(absPath('/s'))
    const mb = 1024 * 1024
    for (let at = 0; at < 3 * mb; at += mb) await files.readRange(absPath('/s/a.jsonl'), at, mb)
    // Three asks, three reads: the first ask read the next two chunks ahead, and nothing past 3 MB.
    expect(reads).toEqual([`a.jsonl@0+${String(mb)}`, `a.jsonl@${String(mb)}+${String(mb)}`, `a.jsonl@${String(2 * mb)}+${String(mb)}`])
    expect(files.counts).toMatchObject({ reads: 3, readsAheadUsed: 2 })
  })

  it('starts nothing ahead once the scan is cancelled', async () => {
    const { inner, reads } = logsFolder()
    const mb = 1024 * 1024
    const controller = new AbortController()
    const files = scanFiles(inner, { signal: controller.signal })
    await files.list(absPath('/s'))
    controller.abort()
    await expect(files.readRange(absPath('/s/a.jsonl'), 0, mb)).rejects.toThrow()
    expect(reads).toEqual([])
  })

  it('does not wait for a read on its way once the scan is cancelled', async () => {
    const { inner } = logsFolder()
    const controller = new AbortController()
    const files = scanFiles({ ...inner, read: () => new Promise(() => undefined) }, { signal: controller.signal })
    const read = files.readRange(absPath('/s/b.jsonl'), 0, 65536)
    controller.abort()
    await expect(read).rejects.toBe(controller.signal.reason)
  })
})
