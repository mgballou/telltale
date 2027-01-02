/** The estimate, the copy pass, delete by pattern, and reading a pruned run from its copy. */

import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { nodeFileAccess } from '../../src/node/file-access-node.js'
import { nodeStorageDisk } from '../../src/node/storage-disk.js'
import { absPath, instant, type AbsPath } from '../../src/primitives.js'
import { ScanIndex } from '../../src/scan-index.js'
import { StorageGuardError } from '../../src/storage/guard.js'
import type { StorageDisk } from '../../src/storage/disk.js'
import { copyPlanOf, type CopyPlan } from '../../src/storage/plan.js'
import type { CopyProgress } from '../../src/storage/store.js'
import { CopyStore, StorageError } from '../../src/storage/store.js'
import { decodeManifest, encodeChange, encodeManifest } from '../../src/storage/manifest.js'
import { withStoredCopies } from '../../src/storage/stored-files.js'
import {
  AGY_RUN,
  bytesUnder,
  CLAUDE_CLIENT,
  CLAUDE_MAIN,
  CLIENT_ID,
  CLIENT_SLUG,
  CODEX_RUN,
  filesUnder,
  host,
  MAIN_ID,
  NOW,
  REPO,
  SLUG,
  world,
} from './fixture.js'
import type { World } from './fixture.js'

const files = nodeFileAccess()
const disk = nodeStorageDisk()

let open: World | null = null
afterEach(() => {
  open?.dispose()
  open = null
})
const make = (): World => (open = world())

const planFor = (w: World, index: ScanIndex, patterns: readonly string[] = []) =>
  copyPlanOf(index.snapshot(), w.sources, [{ folder: 'home', path: w.home }], patterns)

const openStore = (w: World): Promise<CopyStore> => CopyStore.open(disk, w.storage)

/** The log files and meta files the sources hold, which is what a full copy takes. */
const logsOf = (w: World): string[] => [w.claude, w.codex, w.agy].flatMap(filesUnder).filter((p) => /\.(jsonl|meta\.json)$/.test(p) && !p.endsWith('history.jsonl'))
const sizeOf = (paths: readonly string[]): number => paths.reduce((n, p) => n + statSync(p).size, 0)

/** The files under the storage folder, without the store's own list. */
const stored = (w: World): string[] => filesUnder(w.storage).map((p) => relative(w.storage, p)).filter((p) => p !== 'manifest.json')

const copyAll = async (w: World, index: ScanIndex, patterns: readonly string[] = []): Promise<CopyStore> => {
  const store = await openStore(w)
  await store.copy(files, planFor(w, index, patterns))
  return store
}

async function rewriteWithSameMetadata(path: string, rewrite: (text: string) => string): Promise<void> {
  const before = readFileSync(path, 'utf8')
  const after = rewrite(before)
  const info = await files.stat(absPath(path))
  if (info === null) throw new Error('fixture is missing')
  expect(after).not.toBe(before)
  expect(Buffer.byteLength(after)).toBe(Buffer.byteLength(before))
  writeFileSync(path, after)
  utimesSync(path, new Date(info.mtimeMs), new Date(info.mtimeMs))
  expect(await files.stat(absPath(path))).toEqual(info)
}

describe('the estimate', () => {
  it('is the bytes of the logs and their meta files, and writes nothing', async () => {
    const w = make()
    const plan = planFor(w, await w.scan())
    expect(plan.estimatedCopyBytes).toBe(sizeOf(logsOf(w)))
    expect(plan.files.length).toBeGreaterThan(5)
    expect(existsSync(w.storage)).toBe(false)
  })

  it('leaves out a run a pattern matches by path', async () => {
    const w = make()
    const plan = planFor(w, await w.scan(), ['.codex'])
    expect(plan.estimatedCopyBytes).toBe(sizeOf(logsOf(w).filter((p) => !p.includes('.codex'))))
    expect(plan.excluded).toEqual({ files: filesUnder(w.codex).length, bytes: bytesUnder(w.codex) })
  })

  it('leaves out a run a pattern matches by the session’s cwd alone', async () => {
    const w = make()
    const plan = planFor(w, await w.scan(), ['acme-client'])
    const client = join(w.claude, CLIENT_SLUG, `${CLIENT_ID}.jsonl`)
    expect(client).not.toContain('acme')
    expect(plan.estimatedCopyBytes).toBe(sizeOf(logsOf(w)) - statSync(client).size)
    expect(plan.excluded).toEqual({ files: 1, bytes: statSync(client).size })
  })

  it('leaves out the whole run when one of its sub-agent files matches', async () => {
    const w = make()
    const plan = planFor(w, await w.scan(), ['agent-a0000000000000101'])
    expect(plan.files.filter((f) => f.runId === CLAUDE_MAIN)).toEqual([])
    expect(plan.files.some((f) => f.runId === CLAUDE_CLIENT)).toBe(true)
  })

  it('holds back a file whose folder is unknown once there is a pattern, and says so', async () => {
    const w = make()
    const id = '00000000-0000-4000-8000-000000000401'
    const path = join(w.claude, SLUG, `${id}.jsonl`)
    writeFileSync(path, `${JSON.stringify({ type: 'user', sessionId: id, timestamp: '2026-11-30T11:00:00.000Z', message: { role: 'user', content: 'hello' } })}\n`)
    const index = await w.scan()
    expect(planFor(w, index).files.some((f) => f.original === path)).toBe(true)
    const plan = planFor(w, index, ['nothing-matches-this'])
    expect(plan.files.some((f) => f.original === path)).toBe(false)
    expect(plan.unchecked).toEqual({ files: 1, bytes: statSync(path).size })
  })
})

describe('the copy', () => {
  it('reopens a manifest larger than one native read through bounded reads', async () => {
    const w = make()
    const original = absPath(`/${'x'.repeat(17 * 1024 * 1024)}`)
    const manifest = encodeManifest([{
      stored: 'home/missing.jsonl', original, sourceId: w.sources[0]?.id ?? ('' as never),
      runner: 'codex', runId: null, cwds: [], sizeBytes: 0, mtimeMs: instant(0), complete: true,
    }], [])
    expect(manifest.length).toBeGreaterThan(16 * 1024 * 1024)
    await disk.makeRoot(w.storage)
    await disk.create(absPath(join(w.storage, 'manifest.json')), manifest)
    const capped: typeof disk = {
      ...disk,
      readRange: (path, offset, length) => {
        if (length > 16 * 1024 * 1024) throw new Error('native read limit exceeded')
        return disk.readRange(path, offset, length)
      },
    }
    const reopened = await CopyStore.open(capped, w.storage)
    expect(reopened.copies()).toHaveLength(1)
    expect(reopened.copies()[0]?.original).toBe(original)
  })

  it('mirrors the logs below $HOME, byte for byte', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    expect(stored(w).sort()).toEqual(logsOf(w).map((p) => join('home', relative(w.home, p))).sort())
    for (const path of logsOf(w)) expect(readFileSync(join(w.storage, 'home', relative(w.home, path)))).toEqual(readFileSync(path))
    expect(store.storedCopyBytes).toBe(sizeOf(logsOf(w)))
    expect((await openStore(w)).storedCopyBytes).toBe(store.storedCopyBytes)
  })

  it('never copies a run matched by path or by cwd', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan(), ['acme-client', '.codex'])
    expect(stored(w).filter((p) => p.includes('.codex') || p.includes(CLIENT_ID))).toEqual([])
    expect(store.storedCopyBytes).toBe(planFor(w, await w.scan(), ['acme-client', '.codex']).estimatedCopyBytes)
  })

  it('copies nothing when every run matches', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan(), ['/home/dev'])
    expect(stored(w)).toEqual([])
    expect(store.storedCopyBytes).toBe(0)
  })

  it('skips what is unchanged, and copies what grew', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    expect(await store.copy(files, planFor(w, index))).toMatchObject({ copiedFiles: 0, copiedBytes: 0 })
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    appendFileSync(main, `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: '2026-11-30T11:00:00.000Z' })}\n`)
    await w.scan(index)
    expect(await store.copy(files, planFor(w, index))).toMatchObject({ copiedFiles: 1, copiedBytes: statSync(main).size })
    expect(store.storedCopyBytes).toBe(sizeOf(logsOf(w)))
  })

  it('skips a file that changed after the scan rather than copying unchecked bytes', async () => {
    const w = make()
    const index = await w.scan()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    appendFileSync(main, 'written after the scan\n')
    const result = await (await openStore(w)).copy(files, planFor(w, index))
    expect(result.skipped).toContainEqual({ original: main, why: 'changed' })
    expect(existsSync(join(w.storage, 'home', relative(w.home, main)))).toBe(false)
  })

  it('skips a same-size rewrite made after the scan', async () => {
    const w = make()
    const index = await w.scan()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const checked = readFileSync(main)
    const oldMtime = statSync(main).mtimeMs
    writeFileSync(main, Buffer.alloc(checked.length, 0x78))
    utimesSync(main, new Date(oldMtime + 2000), new Date(oldMtime + 2000))
    const store = await openStore(w)
    const result = await store.copy(files, planFor(w, index))
    expect(result.skipped).toContainEqual({ original: main, why: 'changed' })
    expect(existsSync(join(w.storage, 'home', relative(w.home, main)))).toBe(false)
  })

  it('excludes a run whose cwd changes in a same-size incremental rewrite', async () => {
    const w = make()
    const index = await w.scan()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const before = readFileSync(main, 'utf8')
    const after = before.replaceAll(REPO, '/home/dev/projects/private-app')
    expect(Buffer.byteLength(after)).toBe(Buffer.byteLength(before))
    const oldMtime = statSync(main).mtimeMs
    writeFileSync(main, after)
    utimesSync(main, new Date(oldMtime + 2000), new Date(oldMtime + 2000))

    await w.scan(index)
    const plan = planFor(w, index, ['private-app'])
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])

    const store = await openStore(w)
    await store.copy(files, plan)
    expect(stored(w).filter((path) => path.includes(MAIN_ID))).toEqual([])
  })

  it('agrees with a cold scan after an excluded same-size rewrite with preserved mtime', async () => {
    const w = make()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const patterns = ['private-app']
    const index = await w.scan()
    expect(planFor(w, index, patterns).files.some((file) => file.original === main)).toBe(true)
    await rewriteWithSameMetadata(main, (text) => text.replaceAll(REPO, '/home/dev/projects/private-app'))

    await w.scan(index)
    const plan = planFor(w, index, patterns)
    const cold = planFor(w, await w.scan(), patterns)
    expect(plan).toEqual(cold)
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])
    await (await openStore(w)).copy(files, plan)
    expect(stored(w).filter((path) => path.includes(MAIN_ID))).toEqual([])
  })

  it('checks a same-metadata rewrite that completes an excluded trailing line', async () => {
    const w = make()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const record = JSON.stringify({
      type: 'system', sessionId: MAIN_ID, cwd: '/home/dev/projects/private-app',
      timestamp: '2026-11-30T11:00:00.000Z', detail: 'x'.repeat(2 * 1024 * 1024),
    })
    appendFileSync(main, record + ' ')
    const patterns = ['private-app']
    const index = await w.scan()
    expect(planFor(w, index, patterns).files.some((file) => file.original === main)).toBe(true)
    await rewriteWithSameMetadata(main, (text) => text.slice(0, -1) + '\n')

    await w.scan(index)
    const plan = planFor(w, index, patterns)
    expect(plan).toEqual(planFor(w, await w.scan(), patterns))
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])
    await (await openStore(w)).copy(files, plan)
    expect(stored(w).filter((path) => path.includes(MAIN_ID))).toEqual([])
  })

  it.each(['transcript', 'sidecar'])('rejects a same-metadata %s rewrite after planning', async (kind) => {
    const w = make()
    const path = kind === 'transcript'
      ? join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
      : filesUnder(w.claude).find((name) => name.endsWith('agent-a0000000000000101.meta.json'))
    if (path === undefined) throw new Error('fixture sidecar is missing')
    const plan = planFor(w, await w.scan(), ['private-app'])
    await rewriteWithSameMetadata(path, (text) => kind === 'transcript'
      ? text.replaceAll(REPO, '/home/dev/projects/private-app')
      : text.replace('fixture', 'sampled'))

    const store = await openStore(w)
    // Several chunks to a transcript. Each chunk is a read and an append on disk, so a chunk
    // of a few bytes means tens of thousands of them and a time limit passed on a busy machine.
    expect((await store.copy(files, plan, { chunkBytes: 512 })).skipped).toContainEqual({ original: path, why: 'changed' })
    expect(store.copyOf(absPath(path))).toBeNull()
    expect(existsSync(join(w.storage, 'home', relative(w.home, path)))).toBe(false)
  })

  it.each(['transcript', 'sidecar'])('refreshes and replaces a same-metadata %s rewrite that remains eligible', async (kind) => {
    const w = make()
    const path = kind === 'transcript'
      ? join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
      : filesUnder(w.claude).find((name) => name.endsWith('agent-a0000000000000101.meta.json'))
    if (path === undefined) throw new Error('fixture sidecar is missing')
    const index = await w.scan()
    await copyAll(w, index)
    await rewriteWithSameMetadata(path, (text) => kind === 'transcript'
      ? text.replaceAll(REPO, '/home/dev/projects/sampled-app')
      : text.replace('fixture', 'sampled'))

    await w.scan(index)
    const reopened = await openStore(w)
    expect(await reopened.copy(files, planFor(w, index))).toMatchObject({ copiedFiles: 1, skipped: [] })
    const saved = reopened.copyOf(absPath(path))
    if (saved === null) throw new Error('replacement missing')
    expect(Buffer.from(await reopened.readCopy(saved, 0, saved.sizeBytes))).toEqual(readFileSync(path))
  })

  it('excludes a run whose cwd changes before a complete appended line in an incremental rewrite', async () => {
    const w = make()
    const index = await w.scan()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const before = readFileSync(main, 'utf8')
    const rewritten = before.replaceAll(REPO, '/home/dev/projects/private-app')
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(before))
    writeFileSync(main, rewritten)
    appendFileSync(main, `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: '2026-11-30T11:00:00.000Z' })}\n`)
    const oldMtime = statSync(main).mtimeMs
    utimesSync(main, new Date(oldMtime + 2000), new Date(oldMtime + 2000))

    await w.scan(index)
    const plan = planFor(w, index, ['private-app'])
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])

    const store = await openStore(w)
    await store.copy(files, plan)
    expect(stored(w).filter((path) => path.includes(MAIN_ID))).toEqual([])
  })

  it('excludes a Codex run whose cwd changes before a complete appended event in an incremental rewrite', async () => {
    const w = make()
    const index = await w.scan()
    const main = filesUnder(w.codex).find((path) => path.includes('0000000000d1'))
    if (main === undefined) throw new Error('fixture Codex transcript is missing')
    const before = readFileSync(main, 'utf8')
    const rewritten = before.replaceAll(REPO, '/home/dev/projects/private-app')
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(before))
    writeFileSync(main, rewritten)
    appendFileSync(main, `${JSON.stringify({ timestamp: '2026-11-20T10:01:00.000Z', type: 'event_msg', ordinal: 100, payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1795168860 } })}\n`)
    const oldMtime = statSync(main).mtimeMs
    utimesSync(main, new Date(oldMtime + 2000), new Date(oldMtime + 2000))

    await w.scan(index)
    const plan = planFor(w, index, ['private-app'])
    const cold = await w.scan()
    expect(plan.files.filter((file) => file.runId === CODEX_RUN)).toEqual([])
    expect(plan.files).toEqual(planFor(w, cold, ['private-app']).files)

    const store = await openStore(w)
    await store.copy(files, plan)
    expect(stored(w).some((path) => path.includes('0000000000d1'))).toBe(false)
  })

  it('excludes a Claude run whose cwd changes before a complete appended line when mtime is preserved', async () => {
    const w = make()
    const index = await w.scan()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const before = readFileSync(main, 'utf8')
    const rewritten = before.replaceAll(REPO, '/home/dev/projects/private-app')
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(before))
    const oldMtime = index.snapshot().files.find((file) => file.path === main)?.mtimeMs
    expect(oldMtime).toBeDefined()
    writeFileSync(main, rewritten)
    appendFileSync(main, `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: '2026-11-30T11:00:00.000Z' })}\n`)
    utimesSync(main, new Date(oldMtime ?? 0), new Date(oldMtime ?? 0))
    expect((await files.stat(absPath(main)))?.mtimeMs).toBe(oldMtime)

    await w.scan(index)
    const plan = planFor(w, index, ['private-app'])
    const cold = await w.scan()
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])
    expect(plan.files).toEqual(planFor(w, cold, ['private-app']).files)

    const store = await openStore(w)
    await store.copy(files, plan)
    expect(stored(w).filter((path) => path.includes(MAIN_ID))).toEqual([])
  })

  it('excludes a Claude run whose cwd changes when a rewritten unfinished tail shrinks', async () => {
    const w = make()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const complete = readFileSync(main, 'utf8')
    const unfinishedTail = 'unfinished '.repeat(40)
    appendFileSync(main, unfinishedTail)
    const index = await w.scan()
    const oldOffset = index.snapshot().files.find((file) => file.path === main)?.byteOffset
    expect(oldOffset).toBe(Buffer.byteLength(complete))

    const rewritten = complete.replaceAll(REPO, '/home/dev/projects/private-app')
    const replacementTail = `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: '2026-11-30T11:00:00.000Z' })}\n`
    expect(Buffer.byteLength(rewritten + replacementTail)).toBeGreaterThan(oldOffset ?? Number.POSITIVE_INFINITY)
    expect(Buffer.byteLength(rewritten + replacementTail)).toBeLessThan(Buffer.byteLength(complete) + Buffer.byteLength(unfinishedTail))
    const oldMtime = statSync(main).mtimeMs
    writeFileSync(main, rewritten + replacementTail)
    utimesSync(main, new Date(oldMtime + 2000), new Date(oldMtime + 2000))

    await w.scan(index)
    const plan = planFor(w, index, ['private-app'])
    const cold = await w.scan()
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])
    expect(plan.files).toEqual(planFor(w, cold, ['private-app']).files)

    const store = await openStore(w)
    await store.copy(files, plan)
    expect(stored(w).filter((path) => path.includes(MAIN_ID))).toEqual([])
  })

  it('refreshes a sidecar-only update during an incremental scan', async () => {
    const w = make()
    const index = await w.scan()
    const sidecar = filesUnder(w.claude).find((path) => path.endsWith('agent-a0000000000000101.meta.json'))
    if (sidecar === undefined) throw new Error('fixture sidecar is missing')
    const store = await copyAll(w, index)
    const original = readFileSync(sidecar, 'utf8')
    const updated = original.replace('fixture', 'sampled')
    expect(updated).not.toBe(original)
    expect(Buffer.byteLength(updated)).toBe(Buffer.byteLength(original))
    writeFileSync(sidecar, updated)
    const oldMtime = statSync(sidecar).mtimeMs
    utimesSync(sidecar, new Date(oldMtime + 2000), new Date(oldMtime + 2000))

    await w.scan(index)
    await store.copy(files, planFor(w, index))

    const saved = store.copyOf(absPath(sidecar))
    if (saved === null) throw new Error('replacement sidecar missing')
    expect(Buffer.from(await store.readCopy(saved, 0, saved.sizeBytes)).toString()).toBe(updated)
  })

  it('skips a rewrite made after the initial progress event', async () => {
    const w = make()
    const index = await w.scan()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const original = readFileSync(main)
    const mtime = statSync(main).mtimeMs
    const store = await openStore(w)
    let rewritten = false
    const result = await store.copy(files, planFor(w, index), {
      onProgress(progress) {
        if (rewritten || progress.bytesDone !== 0) return
        rewritten = true
        writeFileSync(main, Buffer.alloc(original.length, 0x78))
        utimesSync(main, new Date(mtime + 2000), new Date(mtime + 2000))
      },
    })
    expect(result.skipped).toContainEqual({ original: main, why: 'changed' })
    expect(existsSync(join(w.storage, 'home', relative(w.home, main)))).toBe(false)
  })

  it('does not copy a sidecar append made after the scan', async () => {
    const w = make()
    const index = await w.scan()
    const sidecar = filesUnder(w.claude).find((path) => path.endsWith('agent-a0000000000000101.meta.json'))
    if (sidecar === undefined) throw new Error('fixture sidecar is missing')
    appendFileSync(sidecar, ' ')
    const result = await (await openStore(w)).copy(files, planFor(w, index))
    expect(result.skipped).toContainEqual({ original: sidecar, why: 'changed' })
    expect(existsSync(join(w.storage, 'home', relative(w.home, sidecar)))).toBe(false)
  })

  it('skips a same-size sidecar rewrite made after the scan', async () => {
    const w = make()
    const index = await w.scan()
    const sidecar = filesUnder(w.claude).find((path) => path.endsWith('agent-a0000000000000101.meta.json'))
    if (sidecar === undefined) throw new Error('fixture sidecar is missing')
    const original = readFileSync(sidecar)
    const oldMtime = statSync(sidecar).mtimeMs
    writeFileSync(sidecar, Buffer.alloc(original.length, 0x78))
    utimesSync(sidecar, new Date(oldMtime + 2000), new Date(oldMtime + 2000))

    const result = await (await openStore(w)).copy(files, planFor(w, index))
    expect(result.skipped).toContainEqual({ original: sidecar, why: 'changed' })
    expect(existsSync(join(w.storage, 'home', relative(w.home, sidecar)))).toBe(false)
  })

  it('restores a missing stored sidecar when retrying a complete plan', async () => {
    const w = make()
    const index = await w.scan()
    const sidecar = filesUnder(w.claude).find((path) => path.endsWith('agent-a0000000000000101.meta.json'))
    if (sidecar === undefined) throw new Error('fixture sidecar is missing')
    const expected = readFileSync(sidecar)
    const plan = planFor(w, index)
    const initial = await copyAll(w, index)
    const copyPath = join(w.storage, 'home', relative(w.home, sidecar))
    rmSync(copyPath)

    const reopened = await openStore(w)
    await reopened.copy(files, plan)

    const saved = reopened.copyOf(absPath(sidecar))
    expect(saved).toMatchObject({ complete: true, sizeBytes: expected.length })
    if (saved !== null) expect(Buffer.from(await reopened.readCopy(saved, 0, saved.sizeBytes))).toEqual(expected)
    expect(reopened.storedCopyBytes).toBe(initial.storedCopyBytes)
  })

  it('excludes a run when its sidecar path matches a never-copy rule', async () => {
    const w = make()
    const index = await w.scan()
    const sidecar = filesUnder(w.claude).find((path) => path.endsWith('agent-a0000000000000101.meta.json'))
    if (sidecar === undefined) throw new Error('fixture sidecar is missing')
    const pattern = 'agent-a0000000000000101.meta.json'
    const plan = planFor(w, index, [pattern])
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])

    const store = await openStore(w)
    await store.copy(files, plan)
    expect(store.matching([pattern], index.snapshot()).files).toBe(0)
    expect(stored(w).some((path) => path.includes('agent-a0000000000000101'))).toBe(false)
    expect(sidecar).toContain('agent-a0000000000000101.meta.json')
  })

  it('selects existing copies when a newly discovered sidecar path matches a never-copy rule', async () => {
    const w = make()
    const sidecar = filesUnder(w.claude).find((path) => path.endsWith('agent-a0000000000000101.meta.json'))
    if (sidecar === undefined) throw new Error('fixture sidecar is missing')
    const sidecarBytes = readFileSync(sidecar)
    rmSync(sidecar)
    const index = await w.scan()
    const store = await copyAll(w, index)
    const existingRunCopies = store.copies().filter((copy) => copy.original.includes(MAIN_ID))
    expect(existingRunCopies.length).toBeGreaterThan(0)

    writeFileSync(sidecar, sidecarBytes)
    await w.scan(index)

    const pattern = 'agent-a0000000000000101.meta.json'
    const plan = planFor(w, index, [pattern])
    expect(plan.files.filter((file) => file.runId === CLAUDE_MAIN)).toEqual([])
    expect(store.matching([pattern], index.snapshot()).stored).toEqual(existingRunCopies.map((copy) => copy.stored).sort())
  })

  it('copies only through the last complete line scanned', async () => {
    const w = make()
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const complete = readFileSync(main)
    appendFileSync(main, JSON.stringify({ type: 'user', sessionId: MAIN_ID, cwd: '/private/unscanned', message: { role: 'user', content: 'tail' } }))
    const index = await w.scan()
    const log = index.snapshot().files.find((file) => file.path === main)
    expect(log?.byteOffset).toBe(complete.length)
    const plan = planFor(w, index)
    const copy = plan.files.find((file) => file.original === main)
    expect(copy?.sizeBytes).toBe(complete.length)
    await (await openStore(w)).copy(files, plan)
    expect(readFileSync(join(w.storage, 'home', relative(w.home, main)))).toEqual(complete)
  })

  it('reports progress from 0 to the total, at most ten times a second', async () => {
    const w = make()
    const store = await openStore(w)
    const plan = planFor(w, await w.scan())
    const seen: CopyProgress[] = []
    const at: number[] = []
    let now = 0
    await store.copy(files, plan, {
      chunkBytes: 64,
      clock: () => (now += 30),
      wait: (ms) => {
        now += ms
        return Promise.resolve()
      },
      onProgress: (p) => {
        seen.push(p)
        at.push(now)
      },
    })
    expect(seen[0]).toEqual({ kind: 'copy-progress', bytesDone: 0, bytesTotal: plan.estimatedCopyBytes })
    expect(seen.at(-1)).toEqual({ kind: 'copy-progress', bytesDone: plan.estimatedCopyBytes, bytesTotal: plan.estimatedCopyBytes })
    expect(seen.length).toBeGreaterThan(3)
    const gaps = at.slice(1).map((t, i) => t - (at[i] ?? 0))
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(100)
  })

  it('stops on abort, and keeps nothing half written', async () => {
    const w = make()
    const store = await openStore(w)
    const stop = new AbortController()
    await expect(
      store.copy(files, planFor(w, await w.scan()), {
        chunkBytes: 64,
        signal: stop.signal,
        clock: (() => {
          let now = 0
          return () => (now += 200)
        })(),
        onProgress: (p) => {
          if (p.bytesDone > 2000) stop.abort()
        },
      }),
    ).rejects.toThrow()
    expect(stored(w).filter((p) => p.endsWith('.partial'))).toEqual([])
    const again = await openStore(w)
    expect(again.storedCopyBytes).toBe(bytesUnder(w.storage) - statSync(join(w.storage, 'manifest.json')).size)
  })

  it('counts a file that cannot be read, and copies the rest', async () => {
    const w = make()
    const index = await w.scan()
    const plan = planFor(w, index)
    rmSync(join(w.claude, CLIENT_SLUG, `${CLIENT_ID}.jsonl`))
    const result = await (await openStore(w)).copy(files, plan)
    expect(result.skipped).toEqual([{ original: join(w.claude, CLIENT_SLUG, `${CLIENT_ID}.jsonl`), why: 'gone' }])
    expect(result.copiedFiles).toBe(plan.files.length - 1 + plan.files.filter((f) => f.metaBytes > 0).length)
  })

  it('refuses to write through a link that leads out of the storage folder', async () => {
    const w = make()
    const away = join(w.temp, 'away')
    mkdirSync(away)
    mkdirSync(w.storage, { recursive: true })
    symlinkSync(away, join(w.storage, 'home'), 'dir')
    const store = await openStore(w)
    await expect(store.copy(files, planFor(w, await w.scan()))).rejects.toThrow(StorageGuardError)
    expect(filesUnder(away)).toEqual([])
  })

  it('says the storage failed when its folder cannot be written', async () => {
    const w = make()
    mkdirSync(dirname(w.storage), { recursive: true })
    writeFileSync(w.storage, 'a file where the folder should be')
    const store = await openStore(w)
    await expect(store.copy(files, planFor(w, await w.scan()))).rejects.toThrow(StorageError)
  })

  it('will not touch a storage folder whose list it cannot read', async () => {
    const w = make()
    mkdirSync(w.storage, { recursive: true })
    writeFileSync(join(w.storage, 'manifest.json'), 'not json')
    await expect(openStore(w)).rejects.toThrow(StorageError)
    expect(readFileSync(join(w.storage, 'manifest.json'), 'utf8')).toBe('not json')
  })
})

describe('what a stopped copy leaves', () => {
  const main = (w: World): string => join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
  const copyOfMain = (w: World): string => join(w.storage, 'home', relative(w.home, main(w)))

  it('reopens a format 1 manifest without digests or cleanup paths', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const path = absPath(main(w))
    const rows = store.copies().map((row) => ({ ...row, copyDigest: undefined }))
    writeFileSync(join(w.storage, 'manifest.json'), JSON.stringify({ format: 1, copies: rows }))
    const reopened = await openStore(w)
    const saved = reopened.copyOf(path)
    if (saved === null) throw new Error('legacy copy missing')
    expect(saved.copyDigest).toBeUndefined()
    expect(Buffer.from(await reopened.readCopy(saved, 0, saved.sizeBytes))).toEqual(readFileSync(copyOfMain(w)))
  })

  it('lists each staged path for cleanup before its first write', async () => {
    const w = make()
    const plan = planFor(w, await w.scan())
    let listed = 0
    const store = await CopyStore.open({
      ...disk,
      async create(path, bytes) {
        if (path.endsWith('.partial') && !path.endsWith('manifest.json.partial')) {
          const manifest = decodeManifest(readFileSync(join(w.storage, 'manifest.json')))
          const partial = relative(w.storage, path)
          expect(manifest?.cleanup).toContain(partial)
          expect(manifest?.cleanup).toContain(partial.slice(0, -'.partial'.length))
          listed += 1
        }
        await disk.create(path, bytes)
      },
    }, w.storage)
    await store.copy(files, plan)
    expect(listed).toBe(plan.files.length + plan.files.filter((f) => f.metaBytes > 0).length)
  })

  it.each(['whole', 'cut short'])('opens a list whose last line is %s, and ends the next pass with the list on one line', async (last) => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    const copy = store.copyOf(absPath(main(w)))
    if (copy === null) throw new Error('fixture copy is missing')
    const path = join(w.storage, 'manifest.json')
    const change = encodeChange([{ ...copy, cwds: [] }], [])
    appendFileSync(path, last === 'whole' ? change : change.subarray(0, -1))
    const reopened = await openStore(w)
    expect(reopened.copies()).toHaveLength(store.copies().length)
    expect(reopened.copyOf(copy.original)).toEqual(last === 'whole' ? { ...copy, cwds: [] } : copy)
    await reopened.copy(files, planFor(w, index))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ format: 1, cleanup: [] })
  })

  it('refuses a list with a line it cannot read before the last, and leaves it as it is', async () => {
    const w = make()
    await copyAll(w, await w.scan())
    const path = join(w.storage, 'manifest.json')
    appendFileSync(path, '\n{"copies":\n{"copies":[],"cleanup":[]}')
    const before = readFileSync(path, 'utf8')
    await expect(openStore(w)).rejects.toThrow(StorageError)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  /** Fails the disk's `at`th write. After it a closed app writes nothing more, and a full disk can still rename and delete. */
  const failingAt = (at: number, lands: 'nothing' | 'half' | 'all', after: 'closed' | 'full') => {
    let writes = 0
    const state = { failed: false }
    const write = async (whole: () => Promise<void>, half?: () => Promise<void>): Promise<void> => {
      if (state.failed && (after === 'closed' || half !== undefined)) throw new Error(`the ${after === 'closed' ? 'app is closed' : 'disk is full'}`)
      writes += 1
      if (writes !== at) return whole()
      if (lands === 'all') await whole()
      if (lands === 'half') await half?.()
      state.failed = true
      throw new Error('the write failed')
    }
    const halfOf = (bytes: Uint8Array): Uint8Array => bytes.subarray(0, Math.floor(bytes.length / 2))
    const failing: StorageDisk = {
      ...disk,
      makeRoot: (dir) => write(() => disk.makeRoot(dir)),
      makeDir: (dir) => write(() => disk.makeDir(dir)),
      create: (path, bytes) => write(() => disk.create(path, bytes), () => disk.create(path, halfOf(bytes))),
      append: (path, bytes) => write(() => disk.append(path, bytes), () => disk.append(path, halfOf(bytes))),
      rename: (from, to) => write(() => disk.rename(from, to)),
      removeFile: (path) => write(() => disk.removeFile(path)),
      removeEmptyDir: (dir) => write(() => disk.removeEmptyDir(dir)),
    }
    return { failing, state }
  }

  it.each([
    ...(['the first copy', 'a later copy'] as const).flatMap((pass) => [
      [pass, 'the app closes before', 'nothing', 'closed'],
      [pass, 'the app closes halfway through', 'half', 'closed'],
      [pass, 'the disk fills up halfway through', 'half', 'full'],
      [pass, 'the disk reports a failure after', 'all', 'full'],
    ] as const),
    ['a copy after a stop that cut the list short', 'the app closes before', 'nothing', 'closed'],
  ] as const)('in %s, keeps every saved log whole when %s any one write', async (pass, _, lands, after) => {
    const w = make()
    const index = await w.scan()
    const own = (): CopyPlan => {
      const plan = planFor(w, index)
      return { ...plan, files: plan.files.filter((f) => f.runId === CLAUDE_MAIN || f.runId === CLAUDE_CLIENT) }
    }
    mkdirSync(w.storage, { recursive: true })
    if (pass !== 'the first copy') await (await openStore(w)).copy(files, { ...own(), files: own().files.filter((f) => f.runId === CLAUDE_MAIN) })
    const saved = (await openStore(w)).copies().map((row) => row.original)
    const wasText = new Map(saved.map((path) => [path, readFileSync(path, 'utf8')]))
    appendFileSync(main(w), readFileSync(main(w), 'utf8').split('\n').slice(-2).join('\n'))
    await w.scan(index)
    const plan = own()
    if (pass === 'a copy after a stop that cut the list short') appendFileSync(join(w.storage, 'manifest.json'), '\n{"copies":[')
    const start = join(w.temp, 'start')
    cpSync(w.storage, start, { recursive: true })

    let at = 0
    for (let failed = true; failed;) {
      at += 1
      rmSync(w.storage, { recursive: true })
      cpSync(start, w.storage, { recursive: true })
      const { failing, state } = failingAt(at, lands, after)
      await (await CopyStore.open(failing, w.storage)).copy(files, plan).catch(() => undefined)
      failed = state.failed
      const where = `write ${String(at)}`

      const left = await openStore(w)
      expect(left.copies().every((row) => row.complete), where).toBe(true)
      for (const original of saved) expect(left.copyOf(original), where).not.toBeNull()
      for (const row of left.copies()) {
        const text = Buffer.from(await left.readCopy(row, 0, row.sizeBytes)).toString()
        expect([readFileSync(row.original, 'utf8'), wasText.get(row.original)], where).toContain(text)
      }

      await left.copy(files, plan)
      expect(left.copies().map((row) => row.original).sort(), where).toEqual(plan.files.flatMap((f) => [f.original, ...(f.metaBytes > 0 ? [f.original.replace(/\.jsonl$/, '.meta.json')] : [])]).sort())
      expect(stored(w), where).toEqual(left.copies().map((row) => row.stored).sort())
      expect(JSON.parse(readFileSync(join(w.storage, 'manifest.json'), 'utf8')), where).toMatchObject({ cleanup: [] })
    }
    expect(at).toBeGreaterThan(10)
  })

  it('writes as much to the list for the last of many logs as for the first', async () => {
    const w = make()
    const text = readFileSync(join(w.claude, CLIENT_SLUG, `${CLIENT_ID}.jsonl`), 'utf8')
    for (let i = 0; i < 40; i += 1) {
      const id = `00000000-0000-4000-8000-0000000005${String(i).padStart(2, '0')}`
      writeFileSync(join(w.claude, CLIENT_SLUG, `${id}.jsonl`), text.replaceAll(CLIENT_ID, id))
    }
    const plan = planFor(w, await w.scan())
    const many = { ...plan, files: plan.files.filter((f) => f.original.includes(CLIENT_SLUG)) }
    let bytesToList = 0
    const atFile: number[] = []
    const count = (path: string, bytes: Uint8Array): void => {
      if (path.includes('manifest.json')) bytesToList += bytes.length
      else if (bytes.length === 0) atFile.push(bytesToList)
    }
    const store = await CopyStore.open({
      ...disk,
      create: (path, bytes) => { count(path, bytes); return disk.create(path, bytes) },
      append: (path, bytes) => { count(path, bytes); return disk.append(path, bytes) },
    }, w.storage)
    await store.copy(files, many)
    expect(atFile).toHaveLength(41)
    const each = atFile.slice(1).map((n, i) => n - (atFile[i] ?? 0))
    expect(each.at(-1)).toBeLessThan(1.1 * (each[0] ?? 0))
  })

  it('never leaves a file the list no longer names', async () => {
    const w = make()
    const index = await w.scan()
    await copyAll(w, index)
    // As after a crash between a copy landing and the list being saved.
    appendFileSync(copyOfMain(w), 'landed but not listed\n')
    const store = await openStore(w)
    const stop = new AbortController()
    // Stop once the copy has listed its files and before it writes the first.
    await expect(
      store.copy(files, planFor(w, index), {
        signal: stop.signal,
        onProgress: () => {
          stop.abort()
        },
      }),
    ).rejects.toThrow()
    const found = store.matching(['example-app'])
    expect(found.stored).toContain(join('home', relative(w.home, main(w))))
    await store.remove(found.stored)
    expect(existsSync(copyOfMain(w))).toBe(false)
  })

  it('keeps the committed copy if manifest publication fails after a replacement rename', async () => {
    const w = make()
    const index = await w.scan()
    const originalStore = await copyAll(w, index)
    const original = absPath(main(w))
    const originalCopy = originalStore.copyOf(original)
    if (originalCopy === null) throw new Error('fixture copy is missing')
    const oldMtime = originalCopy.mtimeMs
    const before = readFileSync(original, 'utf8')
    const replacement = Buffer.from(before.replace('One more thing.', 'A fresh thought.'))
    expect(replacement.length).toBe(statSync(original).size)
    writeFileSync(original, replacement)
    utimesSync(original, new Date(oldMtime + 2000), new Date(oldMtime + 2000))
    await w.scan(index)

    let replaced = false
    const destination = copyOfMain(w)
    const manifest = join(w.storage, 'manifest.json')
    const interruptedDisk = {
      ...disk,
      async rename(from: AbsPath, to: AbsPath): Promise<void> {
        if (to !== manifest && !replaced) {
          await disk.rename(from, to)
          replaced = true
          return
        }
        await disk.rename(from, to)
      },
      async append(path: AbsPath, bytes: Uint8Array): Promise<void> {
        if (replaced && path === manifest) throw new Error('simulated interruption before manifest commit')
        await disk.append(path, bytes)
      },
    }
    const store = await CopyStore.open(interruptedDisk, w.storage)
    await expect(store.copy(files, planFor(w, index))).rejects.toThrow('simulated interruption')

    const reopened = await openStore(w)
    expect(readFileSync(destination, 'utf8')).toBe(before)
    expect(reopened.copyOf(original)).toEqual(originalCopy)
    expect(reopened.storedCopyBytes).toBe(originalStore.storedCopyBytes)
  })

  it('keeps the prior copy readable when replacement is cancelled before rename', async () => {
    const w = make()
    const index = await w.scan()
    const original = absPath(main(w))
    const oldBytes = readFileSync(original)
    const store = await copyAll(w, index)
    const destination = copyOfMain(w)
    const originalCopy = store.copyOf(original)
    if (originalCopy === null) throw new Error('fixture copy is missing')
    const oldMtime = originalCopy.mtimeMs
    writeFileSync(original, Buffer.alloc(oldBytes.length, 0x78))
    utimesSync(original, new Date(oldMtime + 2000), new Date(oldMtime + 2000))
    await w.scan(index)
    const stop = new AbortController()
    await expect(store.copy(files, planFor(w, index), {
      signal: stop.signal,
      onProgress(progress) {
        if (progress.bytesDone === 0) stop.abort()
      },
    })).rejects.toThrow()
    const reopened = await openStore(w)
    expect(readFileSync(destination)).toEqual(oldBytes)
    expect(reopened.statCopyOf(original)?.mtimeMs).toBe(oldMtime)
    const savedCopy = reopened.copyOf(original)
    if (savedCopy === null) throw new Error('prior copy is missing after cancellation')
    expect(await reopened.readCopy(savedCopy, 0, oldBytes.length)).toEqual(Uint8Array.from(oldBytes))
  })

  it('keeps the folders it once recorded, should the index forget them', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    const plan = planFor(w, index)
    await store.copy(files, { ...plan, files: plan.files.map((f) => ({ ...f, cwds: [], runId: null })) })
    expect(store.matching(['acme-client']).files).toBe(1)
  })
})

describe('a pattern added later', () => {
  it('reports the stored copies it matches with their size, and deletes nothing', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const before = stored(w)
    const client = join(w.claude, CLIENT_SLUG, `${CLIENT_ID}.jsonl`)
    const found = store.matching(['acme-client'])
    expect(found).toMatchObject({ files: 1, bytes: statSync(client).size })
    expect(found.stored).toEqual([join('home', relative(w.home, client))])
    expect(stored(w)).toEqual(before)
  })

  it('deletes only those', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const total = store.storedCopyBytes
    const before = stored(w)
    const found = store.matching(['.codex'])
    expect(await store.remove(found.stored)).toEqual({ files: found.files, bytes: found.bytes })
    expect(stored(w)).toEqual(before.filter((p) => !p.includes('.codex')))
    expect(store.storedCopyBytes).toBe(total - found.bytes)
    expect((await openStore(w)).storedCopyBytes).toBe(total - found.bytes)
    expect(existsSync(join(w.storage, 'home', '.codex'))).toBe(false)
    expect(filesUnder(w.codex).length).toBe(found.files)
  })

  it('takes a matched sub-agent’s whole run, meta files and all', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const found = store.matching(['agent-a0000000000000101'])
    const main = [join(w.claude, SLUG, `${MAIN_ID}.jsonl`), ...filesUnder(join(w.claude, SLUG, MAIN_ID))]
    expect(found.stored).toEqual(main.map((p) => join('home', relative(w.home, p))).sort())
  })

  it('catches a copy whose session moved into the folder after it was copied', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    expect(store.matching(['secret-site']).files).toBe(0)
    appendFileSync(
      join(w.claude, SLUG, `${MAIN_ID}.jsonl`),
      `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: '/home/dev/projects/secret-site', timestamp: '2026-11-30T11:00:00.000Z' })}\n`,
    )
    await w.scan(index)
    expect(store.matching(['secret-site'], index.snapshot()).files).toBeGreaterThan(0)
  })

  it('catches a run whose new sub-agent works in the folder', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    const sub = join(w.claude, SLUG, MAIN_ID, 'subagents', 'agent-a0000000000000109.jsonl')
    writeFileSync(
      sub,
      `${JSON.stringify({ type: 'user', sessionId: MAIN_ID, agentId: 'a0000000000000109', isSidechain: true, cwd: '/home/dev/projects/secret-site', timestamp: '2026-11-30T11:00:00.000Z', message: { role: 'user', content: 'look' } })}\n`,
    )
    await w.scan(index)
    expect(store.matching(['secret-site'], index.snapshot()).stored.some((p) => p.endsWith(`${MAIN_ID}.jsonl`))).toBe(true)
  })

  it('joins previously unassociated copies when a later scan learns their run id', async () => {
    const w = make()
    const index = await w.scan()
    const plan = planFor(w, index)
    const store = await openStore(w)
    await store.copy(files, { ...plan, files: plan.files.map((file) => ({ ...file, runId: null })) })

    appendFileSync(
      join(w.claude, SLUG, `${MAIN_ID}.jsonl`),
      `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: '/home/dev/projects/secret-site', timestamp: '2026-11-30T11:00:00.000Z' })}\n`,
    )
    await w.scan(index)

    const found = store.matching(['secret-site'], index.snapshot())
    const runCopies = store.copies().filter((copy) => copy.original.includes(MAIN_ID))
    expect(runCopies.length).toBeGreaterThan(1)
    expect(found.stored).toEqual(runCopies.map((copy) => copy.stored).sort())
  })

  it('refuses a delete aimed out of the storage folder, and removes nothing', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const before = stored(w)
    const outside = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    const climb = relative(w.storage, outside)
    await expect(store.remove([...store.matching(['.codex']).stored, climb])).rejects.toThrow(StorageGuardError)
    expect(stored(w)).toEqual(before)
    expect(existsSync(outside)).toBe(true)
  })

  it('refuses a delete through a link out of the storage folder', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const target = store.matching(['.codex']).stored[0] ?? ''
    const day = dirname(join(w.storage, target))
    rmSync(day, { recursive: true })
    symlinkSync(dirname(join(w.home, relative('home', target))), day, 'dir')
    await expect(store.remove([target])).rejects.toThrow(StorageGuardError)
    expect(filesUnder(w.codex).length).toBeGreaterThan(0)
    expect(existsSync(join(w.home, relative('home', target)))).toBe(true)
  })

  it('deletes a tampered list’s path nowhere', async () => {
    const w = make()
    await copyAll(w, await w.scan())
    const outside = join(w.temp, 'outside.jsonl')
    writeFileSync(outside, 'keep\n')
    const listPath = join(w.storage, 'manifest.json')
    const list = JSON.parse(readFileSync(listPath, 'utf8')) as { copies: { stored: string }[] }
    const first = list.copies[0]
    if (first === undefined) throw new Error('no copies')
    first.stored = '../../outside.jsonl'
    writeFileSync(listPath, JSON.stringify(list))
    await expect(openStore(w)).rejects.toThrow(StorageGuardError)
    expect(readFileSync(outside, 'utf8')).toBe('keep\n')
  })

  it('counts a path named twice once', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const found = store.matching(['.codex'])
    expect(await store.remove([...found.stored, ...found.stored])).toEqual({ files: found.files, bytes: found.bytes })
  })

  it('can empty the store', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    await store.remove(store.copies().map((c) => c.stored))
    expect(store.storedCopyBytes).toBe(0)
    expect(stored(w)).toEqual([])
  })
})

describe('a run whose original is gone', () => {
  const rescan = (index: ScanIndex, w: World, store: CopyStore, mode: 'incremental' | 'full' = 'incremental') =>
    index.update(withStoredCopies(files, store), host, w.sources, { now: NOW, mode })

  const opened = async (index: ScanIndex, w: World, store: CopyStore, id: typeof CLAUDE_MAIN) => {
    const run = await index.openRun(withStoredCopies(files, store), host, id, w.sources, { now: NOW })
    if (run.kind !== 'open') throw new Error(`${id} is ${run.kind}`)
    return run
  }

  it('stays in the index and opens in full from the copy', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    const before = await opened(index, w, store, CLAUDE_MAIN)
    rmSync(join(w.claude, SLUG), { recursive: true })
    const update = await rescan(index, w, store)
    expect(update.removedRunIds).toEqual([])
    const after = await opened(index, w, store, CLAUDE_MAIN)
    expect(after.record.steps).toEqual(before.record.steps)
    expect(after.record.subAgents).toEqual(before.record.subAgents)
  })

  it('is found again by a full scan, whatever the runner', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    for (const root of [w.claude, w.codex, join(w.agy, 'brain')]) rmSync(root, { recursive: true })
    const index = ScanIndex.fromSnapshot(null)
    await rescan(index, w, store, 'full')
    const ids = index.entries().map((e) => e.runId)
    expect(ids).toEqual(expect.arrayContaining([CLAUDE_MAIN, CLAUDE_CLIENT, CODEX_RUN, AGY_RUN]))
    for (const id of [CLAUDE_MAIN, CODEX_RUN, AGY_RUN]) expect((await opened(index, w, store, id)).record.steps.length).toBeGreaterThan(0)
  })

  it('reads the original while it is there, even once it has grown past the copy', async () => {
    const w = make()
    const store = await copyAll(w, await w.scan())
    const main = join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
    appendFileSync(main, 'newer\n')
    const info = await withStoredCopies(files, store).stat(absPath(main))
    expect(info?.sizeBytes).toBe(statSync(main).size)
  })

  it('is gone once both the original and the copy are', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    rmSync(join(w.claude, CLIENT_SLUG), { recursive: true })
    await store.remove(store.matching(['acme-client']).stored)
    const update = await rescan(index, w, store)
    expect(update.removedRunIds).toEqual([CLAUDE_CLIENT])
  })

  it('keeps its copy through another copy pass', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index)
    const total = store.storedCopyBytes
    rmSync(join(w.claude, SLUG), { recursive: true })
    await rescan(index, w, store)
    await store.copy(files, planFor(w, index))
    expect(store.storedCopyBytes).toBe(total)
  })

  it('stays when another reader’s index, which lacks it, is taken in', async () => {
    const w = make()
    const index = await w.scan()
    const store = await copyAll(w, index, ['acme-client'])
    const ids = w.sources.map((s) => s.id)
    // The other reader scanned after both runs were pruned.
    rmSync(join(w.claude, SLUG), { recursive: true })
    rmSync(join(w.claude, CLIENT_SLUG), { recursive: true })
    const theirs = (await w.scan()).snapshot()
    const update = index.adoptSources(theirs, ids, { retain: (path) => store.copyOf(path) !== null })
    expect(update.removedRunIds).toEqual([CLAUDE_CLIENT])
    expect((await opened(index, w, store, CLAUDE_MAIN)).record.steps.length).toBeGreaterThan(0)
  })
})
