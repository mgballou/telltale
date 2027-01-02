/**
 * Never-copy sees every folder a session names, wherever the log keeps it, and an incremental
 * scan excludes what a cold scan excludes. Each case ends with a real copy pass into an empty
 * store: nothing of the run may land.
 */

import { appendFileSync, chmodSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { AgySummaryRow } from '../../src/agy-head.js'
import { FileAccessError } from '../../src/errors.js'
import type { FileAccess } from '../../src/file-access.js'
import { nodeFileAccess } from '../../src/node/file-access-node.js'
import { nodeStorageDisk } from '../../src/node/storage-disk.js'
import type { RunId } from '../../src/primitives.js'
import { absPath, runId } from '../../src/primitives.js'
import type { ScanHost } from '../../src/scan-index.js'
import { ScanIndex, scanIndexSnapshotOf } from '../../src/scan-index.js'
import type { CopyPlan } from '../../src/storage/plan.js'
import { copyPlanOf } from '../../src/storage/plan.js'
import { CopyStore } from '../../src/storage/store.js'
import { AGY_ROWS, AGY_RUN, CLAUDE_MAIN, CLIENT, CODEX_RUN, filesUnder, hostWith, MAIN_ID, NOW, REPO, SLUG, world } from './fixture.js'
import type { World } from './fixture.js'

let open: World | null = null
afterEach(() => {
  open?.dispose()
  open = null
})
const make = (): World => (open = world())

const files = nodeFileAccess()
const PATTERNS = ['acme-client']
const ROOT_ID = '00000000-0000-4000-8000-0000000000e1'
const SUB_ID = '00000000-0000-4000-8000-0000000000e2'

const planOf = (w: World, index: ScanIndex, patterns: readonly string[] = PATTERNS): CopyPlan =>
  copyPlanOf(index.snapshot(), w.sources, [{ folder: 'home', path: w.home }], patterns)

const ofRun = (plan: CopyPlan, run: RunId): number => plan.files.filter((f) => f.runId === run).length

/** Copies `plan` and returns the stored paths that hold `id`. */
async function landed(w: World, plan: CopyPlan, id: string): Promise<readonly string[]> {
  await (await CopyStore.open(nodeStorageDisk(), w.storage)).copy(files, plan)
  return filesUnder(w.storage).map((p) => relative(w.storage, p)).filter((p) => p.includes(id))
}

const rootRow = (change: Partial<AgySummaryRow>): ScanHost =>
  hostWith(AGY_ROWS.map((row) => (row.conversationId === ROOT_ID ? { ...row, ...change } : row)))

const uri = (path: string): string => `file://${path}`

const writeHistory = (w: World, lines: readonly Record<string, unknown>[]): void => {
  writeFileSync(join(w.agy, 'history.jsonl'), lines.map((line) => `${JSON.stringify({ display: 'x', ...line })}\n`).join(''))
}
const named = (workspace: unknown, timestamp: number, conversationId = ROOT_ID): Record<string, unknown> => ({ workspace, timestamp, conversationId })

describe('an Antigravity folder that changes while the transcript does not', () => {
  it.each([true, false])('is caught from the summary row (contents verified: %s)', async (verifyCopyContents) => {
    const w = make()
    const index = await w.scan()
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(2)
    const moved = rootRow({ workspaceUris: [uri(CLIENT)] })

    await w.scan(index, { host: moved, verifyCopyContents })
    const plan = planOf(w, index)
    expect(plan).toEqual(planOf(w, await w.scan(undefined, { host: moved })))
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })

  it('is caught from history.jsonl when no summary row names the session', async () => {
    const w = make()
    const host = hostWith([])
    writeHistory(w, [named(REPO, 1)])
    const index = await w.scan(undefined, { host })
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(1)
    writeHistory(w, [named(CLIENT, 1)])

    await w.scan(index, { host })
    const plan = planOf(w, index)
    expect(plan).toEqual(planOf(w, await w.scan(undefined, { host })))
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })

  it('moves the run to its new project, and back out of the exclusion when the row says so', async () => {
    const w = make()
    const index = await w.scan(undefined, { host: rootRow({ workspaceUris: [uri(`${CLIENT}/work`)] }) })
    const before = index.entry(AGY_RUN)?.projectId
    await w.scan(index)
    expect(index.entry(AGY_RUN)?.projectId).not.toBe(before)
    expect(index.entries()).toEqual((await w.scan()).entries().map((e) => expect.objectContaining({ runId: e.runId, projectId: e.projectId }) as unknown))
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(2)
  })

  it('follows a sub-agent whose row names another parent', async () => {
    const w = make()
    const other = '00000000-0000-4000-8000-0000000000e9'
    const logs = (id: string): string => join(w.agy, 'brain', id, '.system_generated', 'logs')
    mkdirSync(logs(other), { recursive: true })
    writeFileSync(join(logs(other), 'transcript_full.jsonl'), readFileSync(join(logs(ROOT_ID), 'transcript_full.jsonl')))
    const extra: AgySummaryRow = { conversationId: other, workspaceUris: [uri(CLIENT)], parentConversationId: '', nestingDepth: 0, agentName: '' }
    const index = await w.scan(undefined, { host: hostWith([...AGY_ROWS, extra]) })
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(2)

    const moved = hostWith([...AGY_ROWS.map((r) => (r.conversationId === SUB_ID ? { ...r, parentConversationId: other } : r)), extra])
    await w.scan(index, { host: moved })
    const plan = planOf(w, index)
    expect(plan).toEqual(planOf(w, await w.scan(undefined, { host: moved })))
    expect(index.entry(runId(`agy:${other}`))?.fileFingerprints).toHaveLength(2)
    expect(index.entry(AGY_RUN)?.fileFingerprints).toHaveLength(1)
    expect(await landed(w, plan, SUB_ID)).toEqual([])
  })

  it('keeps the run whole but copies nothing while the summaries cannot be read', async () => {
    const w = make()
    const index = await w.scan()
    const entries = index.entries()
    await w.scan(index, { host: { ...hostWith([]), agySummaries: () => Promise.reject(new Error('locked')) } })
    expect(index.entries()).toEqual(entries)
    const plan = planOf(w, index)
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(plan.unchecked.files).toBe(2)
    await w.scan(index)
    expect(index.entries().map((e) => e.projectId)).toEqual(entries.map((e) => e.projectId))
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(2)
  })
})

describe('Antigravity summaries that come back empty', () => {
  it.each([
    ['a folder history lacks', uri(CLIENT)],
    ['a folder it could not read', 'remote://box/acme'],
  ])('do not let a run out on what history says, even as its log grows: %s', async (_name, second) => {
    const w = make()
    writeHistory(w, [named(REPO, 1)])
    const index = await w.scan(undefined, { host: rootRow({ workspaceUris: [uri(REPO), second] }) })
    // The host answers [] for a database it cannot read; twice, so the first answer sticks.
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) appendFileSync(join(w.agy, 'brain', ROOT_ID, '.system_generated', 'logs', 'transcript_full.jsonl'), '\n')
      await w.scan(index, { host: hostWith([]) })
      const plan = planOf(w, index)
      expect(ofRun(plan, AGY_RUN)).toBe(0)
      expect(await landed(w, plan, ROOT_ID)).toEqual([])
    }
    await w.scan(index)
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(2)
  })
})

describe('an Antigravity history.jsonl that is there but cannot be read', () => {
  it('holds every session back, whatever its row says', async () => {
    const w = make()
    mkdirSync(join(w.agy, 'history.jsonl'))
    const plan = planOf(w, await w.scan())
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(plan.unchecked.files).toBe(2)
  })
})

describe('an Antigravity session with several folders', () => {
  it.each([
    ['last', [uri(REPO), uri(CLIENT)]],
    ['first', [uri(CLIENT), uri(REPO)]],
  ])('is excluded when the matched one comes %s in its row', async (_where, workspaceUris) => {
    const w = make()
    const plan = planOf(w, await w.scan(undefined, { host: rootRow({ workspaceUris }) }))
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(plan.excluded.files).toBeGreaterThanOrEqual(2)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })

  it('is excluded when a later history line names the matched one', async () => {
    const w = make()
    writeHistory(w, [named(REPO, 1), named(CLIENT, 2)])
    const plan = planOf(w, await w.scan(undefined, { host: hostWith([]) }))
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })

  it('is excluded when history names a folder its row does not', async () => {
    const w = make()
    writeHistory(w, [named(CLIENT, 2)])
    const plan = planOf(w, await w.scan())
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })

  it('is held back when one of its folders cannot be read as a path', async () => {
    const w = make()
    const plan = planOf(w, await w.scan(undefined, { host: rootRow({ workspaceUris: [uri(REPO), 'remote://box/acme'] }) }))
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(plan.unchecked.files).toBe(2)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })
})

const claudeLog = (w: World): string => join(w.claude, SLUG, `${MAIN_ID}.jsonl`)
const codexLog = (w: World): string => {
  const found = filesUnder(w.codex).find((p) => p.includes('0000000000d1'))
  if (found === undefined) throw new Error('fixture Codex transcript is missing')
  return found
}

describe('storage lookup and cleanup', () => {
  const canRefuseDirectoryAccess = process.platform !== 'win32' && process.getuid?.() !== 0
  const lookupCases = (['copy', 'remove', 'real permission refusal'] as const)
    .filter((test) => test !== 'real permission refusal' || canRefuseDirectoryAccess)
  it.each(lookupCases)('keeps a saved run after a lookup refusal during %s', async (mutation) => {
    const w = make()
    const disk = nodeStorageDisk()
    const store = await CopyStore.open(disk, w.storage)
    await store.copy(files, planOf(w, await w.scan()))
    const original = absPath(claudeLog(w))
    const saved = store.copyOf(original)
    const codex = store.copyOf(absPath(codexLog(w)))
    if (saved === null || codex === null) throw new Error('fixture copies are missing')
    const bytes = readFileSync(join(w.storage, saved.stored))
    rmSync(original)
    appendFileSync(codexLog(w), '\n')
    const dir = dirname(join(w.storage, saved.stored))
    const checkedDisk = mutation === 'real permission refusal' ? disk : {
      ...disk,
      entry(path: Parameters<typeof disk.entry>[0]) {
        if (path === dir) return Promise.reject(new Error('fixture lookup refusal'))
        return disk.entry(path)
      },
    }
    const plan = planOf(w, await w.scan())
    if (mutation === 'real permission refusal') chmodSync(dir, 0o600)
    try {
      const unavailable = await CopyStore.open(checkedDisk, w.storage)
      expect(unavailable.copyOf(original)).toBeNull()
      if (mutation === 'remove') await unavailable.remove([codex.stored])
      else await unavailable.copy(files, { ...plan, files: plan.files.filter((file) => file.runId === CODEX_RUN) })
    } finally {
      if (mutation === 'real permission refusal') chmodSync(dir, 0o700)
    }
    const reopened = await CopyStore.open(disk, w.storage)
    expect(reopened.copyOf(original)).toEqual(saved)
    expect(readFileSync(join(w.storage, saved.stored))).toEqual(bytes)
  })

  it.each(['replace', 'recover cleanup', 'remove'] as const)('preserves an unlisted partial beside a committed transcript on %s', async (mutation) => {
    const w = make()
    const original = absPath(claudeLog(w))
    const plan = planOf(w, await w.scan())
    const disk = nodeStorageDisk()
    const store = await CopyStore.open(disk, w.storage)
    await store.copy(files, { ...plan, files: plan.files.filter((file) => file.original === original) })
    const saved = store.copyOf(original)
    if (saved === null) throw new Error('fixture copy is missing')
    const oldPath = join(w.storage, saved.stored)
    const partial = oldPath + '.partial'
    writeFileSync(partial, 'unlisted fixture')

    if (mutation !== 'remove') {
      appendFileSync(original, '\n')
      const updated = planOf(w, await w.scan())
      const onlyRoot = { ...updated, files: updated.files.filter((file) => file.original === original) }
      if (mutation === 'recover cleanup') {
        const blocked = await CopyStore.open({
          ...disk,
          removeFile(path) {
            if (path === oldPath) return Promise.reject(new Error('fixture cleanup refusal'))
            return disk.removeFile(path)
          },
        }, w.storage)
        await expect(blocked.copy(files, onlyRoot)).rejects.toThrow('fixture cleanup refusal')
        expect(readFileSync(partial, 'utf8')).toBe('unlisted fixture')
        const reopened = await CopyStore.open(disk, w.storage)
        expect((await reopened.copy(files, onlyRoot)).copiedFiles).toBe(0)
      } else {
        expect((await store.copy(files, onlyRoot)).copiedFiles).toBe(1)
      }
      const replacement = (await CopyStore.open(disk, w.storage)).copyOf(original)
      if (replacement === null) throw new Error('replacement copy is missing')
      expect(readFileSync(join(w.storage, replacement.stored))).toEqual(readFileSync(original))
    } else {
      await store.remove([saved.stored])
      expect((await CopyStore.open(nodeStorageDisk(), w.storage)).copyOf(original)).toBeNull()
    }
    expect(filesUnder(w.storage)).not.toContain(oldPath)
    expect(readFileSync(partial, 'utf8')).toBe('unlisted fixture')
  })

  it.each(['remove', 'replace'] as const)('leaves no bytes of an interrupted legacy copy on %s', async (mutation) => {
    const w = make()
    const original = absPath(claudeLog(w))
    const plan = planOf(w, await w.scan())
    const onlyRoot = { ...plan, files: plan.files.filter((file) => file.original === original) }
    await (await CopyStore.open(nodeStorageDisk(), w.storage)).copy(files, onlyRoot)
    // As the older writer left it: the row is saved as incomplete before the partial is written,
    // and the stop came after the append and before the rename.
    const list = join(w.storage, 'manifest.json')
    const saved = JSON.parse(readFileSync(list, 'utf8')) as { copies: { stored: string }[] }
    const stored = saved.copies[0]?.stored
    if (stored === undefined) throw new Error('fixture copy is missing')
    const partial = join(w.storage, `${stored}.partial`)
    renameSync(join(w.storage, stored), partial)
    writeFileSync(list, JSON.stringify({ format: 1, copies: saved.copies.map((row) => ({ ...row, complete: false })) }))

    const store = await CopyStore.open(nodeStorageDisk(), w.storage)
    if (mutation === 'replace') {
      expect((await store.copy(files, onlyRoot)).copiedFiles).toBe(1)
      expect(filesUnder(w.storage)).not.toContain(partial)
    }
    const found = store.matching([original])
    expect(found.stored).toHaveLength(1)
    await store.remove(found.stored)
    expect((await CopyStore.open(nodeStorageDisk(), w.storage)).matching([original]).stored).toEqual([])
    expect(filesUnder(w.storage)).toEqual([list])
  })

  it.each(['', '.partial'] as const)('preserves an unlisted destination%s when staging fails and on retry', async (suffix) => {
    const w = make()
    const plan = planOf(w, await w.scan())
    const root = plan.files.find((file) => file.original === claudeLog(w))
    if (root === undefined) throw new Error('fixture transcript is missing')
    const occupied = join(w.storage, root.stored + suffix)
    mkdirSync(dirname(occupied), { recursive: true })
    writeFileSync(occupied, 'unlisted fixture')
    const store = await CopyStore.open(nodeStorageDisk(), w.storage)
    const onlyRoot = { ...plan, files: [root] }
    expect((await store.copy(refusing('readRange', root.original), onlyRoot)).copiedFiles).toBe(0)
    expect(readFileSync(occupied, 'utf8')).toBe('unlisted fixture')
    expect((await store.copy(files, onlyRoot)).copiedFiles).toBe(1)
    expect(store.copyOf(root.original)?.stored).not.toBe(root.stored)
    expect(readFileSync(occupied, 'utf8')).toBe('unlisted fixture')
  })
})

const AT = '2026-11-30T11:00:00.000Z'

describe('a folder on a line the parser does not accept, or does not take one from', () => {
  it.each<[string, unknown]>([
    ['an unknown type', { type: 'future-record', cwd: CLIENT }],
    ['an unknown type that nests it', { type: 'future-record', context: { places: [{ cwd: CLIENT }] } }],
    ['an assistant record with an invalid message', { type: 'assistant', sessionId: MAIN_ID, cwd: CLIENT, timestamp: AT, message: 7 }],
    ['a record with no type', { cwd: CLIENT }],
    ['an attachment that nests it', { type: 'attachment', sessionId: MAIN_ID, cwd: REPO, timestamp: AT, attachment: { type: 'x', place: { cwd: CLIENT } } }],
    ['a system record that nests it', { type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: AT, place: { worktreePath: CLIENT } }],
  ])('excludes a Claude run: %s', async (_name, line) => {
    const w = make()
    appendFileSync(claudeLog(w), `${JSON.stringify(line)}\n`)
    const plan = planOf(w, await w.scan())
    expect(ofRun(plan, CLAUDE_MAIN)).toBe(0)
    expect(plan.unchecked.files).toBe(0)
    expect(await landed(w, plan, MAIN_ID)).toEqual([])
  })

  it.each<[string, unknown]>([
    ['an unknown type', { type: 'future_context', payload: { cwd: CLIENT } }],
    ['an unknown event', { type: 'event_msg', payload: { type: 'future_event', cwd: CLIENT } }],
    ['an invalid turn_context', { type: 'turn_context', payload: { cwd: CLIENT, model: 7 } }],
    ['a known event', { timestamp: AT, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { cwd: CLIENT } } }],
    ['a workspace root in applied thread settings', { timestamp: AT, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { cwd: REPO, runtime_workspace_roots: [CLIENT] } } }],
    ['an environment in world_state', { timestamp: AT, type: 'world_state', payload: { full: false, state: { environments: { environments: { local: { status: 'available', cwd: CLIENT } } } } } }],
    ['an environment named by a file URI', { timestamp: AT, type: 'world_state', payload: { full: false, state: { environments: { environments: { local: { status: 'available', cwd: `file://${CLIENT}` } } } } } }],
    ['a workspace root in turn_context', { timestamp: AT, type: 'turn_context', payload: { cwd: REPO, workspace_roots: [CLIENT] } }],
    ['a completed message item', { timestamp: AT, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', environment: { cwd: REPO, workspaceRoots: [CLIENT] } } } }],
    ['a folder in a compacted record', { timestamp: AT, type: 'compacted', payload: { message: 'x', state: { cwd: CLIENT } } }],
    ['a workspace root', { timestamp: AT, type: 'session_meta', payload: { cwd: REPO, runtime_workspace_roots: [REPO, CLIENT] } }],
  ])('excludes a Codex run: %s', async (_name, line) => {
    const w = make()
    appendFileSync(codexLog(w), `${JSON.stringify(line)}\n`)
    const plan = planOf(w, await w.scan())
    expect(ofRun(plan, CODEX_RUN)).toBe(0)
    expect(plan.unchecked.files).toBe(0)
    expect(await landed(w, plan, '0000000000d1')).toEqual([])
  })

  it.each([
    ['is not JSON', `{"type":"user","cwd":"${CLIENT}","mess\n`],
    ['names a relative one', `${JSON.stringify({ type: 'user', sessionId: MAIN_ID, cwd: '../acme-client', timestamp: AT, message: { role: 'user', content: 'x' } })}\n`],
  ])('holds the whole run back when the line %s, and copies it once there is no pattern', async (_name, line) => {
    const w = make()
    const sub = filesUnder(w.claude).find((p) => p.endsWith('agent-a0000000000000101.jsonl'))
    if (sub === undefined) throw new Error('fixture sub-agent is missing')
    appendFileSync(sub, line)
    const index = await w.scan()
    const plan = planOf(w, index)
    expect(ofRun(plan, CLAUDE_MAIN)).toBe(0)
    expect(plan.unchecked.files).toBeGreaterThan(1)
    expect(await landed(w, plan, MAIN_ID)).toEqual([])
    expect(ofRun(planOf(w, index, []), CLAUDE_MAIN)).toBeGreaterThan(1)
  })

  it('ignores cwd properties in Codex tool schemas but still checks the session folder', async () => {
    const w = make()
    const path = codexLog(w)
    const tools = [{ name: 'inspect', input_schema: { type: 'object', properties: { cwd: { type: 'string' } } } }]
    writeFileSync(path, readFileSync(path, 'utf8').replace('"payload":{', `"payload":{"dynamic_tools":${JSON.stringify(tools)},`))
    const index = await w.scan()
    expect(await landed(w, planOf(w, index), '0000000000d1')).toHaveLength(1)
    expect(ofRun(planOf(w, index, [REPO]), CODEX_RUN)).toBe(0)
  })

  it('checks a worktree in a sidecar after its log disappears', async () => {
    const w = make()
    const index = await w.scan()
    const meta = filesUnder(w.claude).find((p) => p.endsWith(SUB_META))
    if (meta === undefined) throw new Error('fixture sidecar is missing')
    rmSync(meta.replace('.meta.json', '.jsonl'))
    writeFileSync(meta, JSON.stringify({ worktreePath: CLIENT }))
    for (const from of [index, undefined]) {
      const scanned = await w.scan(from)
      const plan = planOf(w, scanned)
      expect(await landed(w, plan, MAIN_ID)).toEqual([])
      expect(plan.excluded.files).toBeGreaterThan(1)
      expect(planOf(w, reloaded(scanned))).toEqual(plan)
    }
    rmSync(meta)
    expect(ofRun(planOf(w, await w.scan(index)), CLAUDE_MAIN)).toBeGreaterThan(0)
  })

  it('excludes a run whose sub-agent meta file names the matched folder', async () => {
    const w = make()
    const meta = filesUnder(w.claude).find((p) => p.endsWith('agent-a0000000000000101.meta.json'))
    if (meta === undefined) throw new Error('fixture sidecar is missing')
    writeFileSync(meta, JSON.stringify({ agentType: 'Explore', worktreePath: CLIENT }))
    const plan = planOf(w, await w.scan())
    expect(ofRun(plan, CLAUDE_MAIN)).toBe(0)
    expect(await landed(w, plan, MAIN_ID)).toEqual([])
  })

  it('leaves out what tools were given and gave back, and what a session may only write to', async () => {
    const w = make()
    appendFileSync(codexLog(w), [
      { timestamp: AT, type: 'response_item', payload: { type: 'mcp_tool_call', call_id: 'c', name: 't', arguments: { cwd: '../acme-client' } } },
      { timestamp: AT, type: 'response_item', payload: { type: 'mcp_tool_call_output', call_id: 'c', output: { cwd: CLIENT } } },
      { timestamp: AT, type: 'turn_context', payload: { cwd: REPO, sandbox_policy: { writable_roots: [CLIENT] } } },
    ].map((line) => `${JSON.stringify(line)}\n`).join(''))
    appendFileSync(claudeLog(w), `${JSON.stringify({
      type: 'assistant', sessionId: MAIN_ID, cwd: REPO, timestamp: AT,
      message: { id: 'm', role: 'assistant', model: 'claude-x', content: [{ type: 'tool_use', id: 't', name: 'T', input: { cwd: '../acme-client' } }] },
    })}\n`)
    const index = await w.scan()
    expect(ofRun(planOf(w, index), CODEX_RUN)).toBeGreaterThan(0)
    expect(ofRun(planOf(w, index), CLAUDE_MAIN)).toBeGreaterThan(1)
  })

  it('does not hold a run back for a broken line that names no folder', async () => {
    const w = make()
    appendFileSync(claudeLog(w), '{"type":"user","mess\n')
    expect(ofRun(planOf(w, await w.scan()), CLAUDE_MAIN)).toBeGreaterThan(1)
  })
})

describe('a transcript the index never read', () => {
  it.each(['orphan', 'duplicate'])('reports the %s without writing an empty copy', async (kind) => {
    const w = make()
    if (kind === 'orphan') rmSync(claudeLog(w))
    else {
      const other = join(w.claude, 'another-project')
      mkdirSync(other)
      writeFileSync(join(other, MAIN_ID + '.jsonl'), readFileSync(claudeLog(w)))
    }
    const index = await w.scan()
    const waiting = index.snapshot().waiting.filter((f) => f.path.includes(MAIN_ID))
    expect(waiting.length).toBeGreaterThan(0)
    const plan = planOf(w, index, [])
    const store = await CopyStore.open(nodeStorageDisk(), w.storage)
    const result = await store.copy(files, plan)
    for (const { path } of waiting) {
      expect(store.copyOf(path)).toBeNull()
      expect(result.skipped).toContainEqual({ original: path, why: 'unreadable' })
    }
    expect(plan.unchecked.files).toBe(waiting.length)
    expect(store.storedCopyBytes).toBe(plan.estimatedCopyBytes)
  })
})

describe('a metadata-only scan', () => {
  const next = (cwd: string): string =>
    `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd, timestamp: AT })}\n`

  it('resumes a grown log with a digest of all its lines, so it can be copied', async () => {
    const w = make()
    const index = await w.scan(undefined, { verifyCopyContents: false })
    appendFileSync(claudeLog(w), next(REPO))
    await w.scan(index, { verifyCopyContents: false })
    const plan = planOf(w, index)
    expect(plan).toEqual(planOf(w, await w.scan()))
    expect(await landed(w, plan, `${MAIN_ID}.jsonl`)).toHaveLength(1)
  })

  it('catches an excluded folder in the lines it resumed on', async () => {
    const w = make()
    const index = await w.scan(undefined, { verifyCopyContents: false })
    appendFileSync(claudeLog(w), `${JSON.stringify({ type: 'future-record', cwd: CLIENT })}\n`)
    await w.scan(index, { verifyCopyContents: false })
    const plan = planOf(w, index)
    expect(ofRun(plan, CLAUDE_MAIN)).toBe(0)
    expect(await landed(w, plan, MAIN_ID)).toEqual([])
  })

  it.each(['append', 'rewrite'])('skips the whole run when a late sidecar fails verification after %s', async (change) => {
    const w = make()
    const plan = planOf(w, await w.scan())
    const meta = filesUnder(w.claude).find((p) => p.endsWith('agent-a0000000000000103.meta.json'))
    if (meta === undefined) throw new Error('fixture sidecar is missing')
    if (change === 'append') appendFileSync(meta, ' ')
    else {
      const mtime = new Date(Math.round(statSync(meta).mtimeMs))
      writeFileSync(meta, readFileSync(meta, 'utf8').replace('fixture', 'sampled'))
      utimesSync(meta, mtime, mtime)
      expect((await files.stat(absPath(meta)))?.mtimeMs).toBe(mtime.getTime())
    }
    const store = await CopyStore.open(nodeStorageDisk(), w.storage)
    const result = await store.copy(files, plan)
    expect(result.skipped).toContainEqual({ original: meta, why: 'changed' })
    expect(filesUnder(w.storage).filter((path) => path.includes(MAIN_ID))).toEqual([])
    expect(store.copies().some((row) => row.runId === CODEX_RUN && row.complete)).toBe(true)
  })

  it('keeps prior copies readable if a sibling changes before replacement', async () => {
    const w = make()
    const index = await w.scan()
    const store = await CopyStore.open(nodeStorageDisk(), w.storage)
    await store.copy(files, planOf(w, index))
    const root = absPath(claudeLog(w))
    const original = readFileSync(root)
    const meta = filesUnder(w.claude).find((p) => p.endsWith(SUB_META))
    if (meta === undefined) throw new Error('fixture sidecar is missing')
    appendFileSync(root, next(REPO))
    appendFileSync(meta, ' ')
    const plan = planOf(w, await w.scan(index))
    const result = await store.copy(files, plan, {
      onProgress(progress) {
        if (progress.bytesDone === 0) appendFileSync(meta, ' ')
      },
    })
    expect(result.copiedFiles).toBe(0)
    const reopened = await CopyStore.open(nodeStorageDisk(), w.storage)
    const saved = reopened.copyOf(root)
    if (saved === null) throw new Error('previous root missing')
    expect(await reopened.readCopy(saved, 0, saved.sizeBytes)).toEqual(Uint8Array.from(original))
    expect(filesUnder(w.storage).some((p) => p.endsWith('.partial'))).toBe(false)
  })

  it.each(['rename', 'read', 'snapshot', 'manifest', 'stale-sidecar', 'late-root', 'late-rewrite'] as const)(
    'preserves the previous run after %s', async (fault) => {
      const w = make()
      const disk = nodeStorageDisk()
      const index = await w.scan()
      const onlyRun = (): CopyPlan => {
        const plan = planOf(w, index)
        return { ...plan, files: plan.files.filter((file) => file.runId === CLAUDE_MAIN) }
      }
      const store = await CopyStore.open(disk, w.storage)
      await store.copy(files, onlyRun())
      const root = absPath(claudeLog(w))
      const meta = absPath(filesUnder(w.claude).find((p) => p.endsWith(SUB_META)) ?? '')
      const saved = [root, meta].map((path) => readFileSync(path))
      appendFileSync(root, next(REPO))
      if (fault !== 'stale-sidecar') appendFileSync(meta, ' ')
      await w.scan(index)
      const plan = onlyRun()
      if (fault === 'stale-sidecar') writeFileSync(meta, JSON.stringify({ worktreePath: CLIENT }))
      let renames = 0
      let snapshotted = false
      let appended = false
      const snapshot = absPath(join(w.temp, 'snapshot'))
      const copying = await CopyStore.open({
        ...disk,
        rename(from, to) {
          if (!to.endsWith('manifest.json')) renames += 1
          if (fault === 'rename' && !to.endsWith('manifest.json') && renames === 2) {
            return Promise.reject(new Error('fixture write refusal'))
          }
          return disk.rename(from, to)
        },
        append(path, bytes) {
          if (fault === 'manifest' && path.endsWith('manifest.json') && renames === 2) {
            return Promise.reject(new Error('fixture write refusal'))
          }
          return disk.append(path, bytes)
        },
      }, w.storage)
      const access: FileAccess = {
        ...files,
        readRange(path, offset, length) {
          if (path === meta && fault === 'read') return refusing('readRange', SUB_META).readRange(path, offset, length)
          if (path === meta && (fault === 'late-root' || fault === 'late-rewrite') && !appended) {
            appended = true
            if (fault === 'late-root') appendFileSync(root, next(CLIENT))
            else {
              const mtime = new Date(Math.round(statSync(root).mtimeMs))
              writeFileSync(root, readFileSync(root, 'utf8').replace('example-app', 'private-app'))
              utimesSync(root, mtime, mtime)
            }
          }
          return files.readRange(path, offset, length)
        },
      }
      const result = copying.copy(access, plan, {
        onProgress(progress) {
          if (fault === 'snapshot' && progress.bytesDone === 0 && !snapshotted) {
            snapshotted = true
            cpSync(w.storage, snapshot, { recursive: true })
          }
        },
      })
      if (fault === 'rename' || fault === 'manifest') await expect(result).rejects.toThrow('fixture write refusal')
      else if (fault === 'snapshot') await result
      else expect((await result).copiedFiles).toBe(0)
      const reopened = await CopyStore.open(disk, fault === 'snapshot' ? snapshot : w.storage)
      for (const [i, path] of [root, meta].entries()) {
        const copy = reopened.copyOf(path)
        expect(copy).not.toBeNull()
        if (copy !== null) expect(Buffer.from(await reopened.readCopy(copy, 0, copy.sizeBytes))).toEqual(saved[i])
      }
    },
  )

  it.each(['new-sidecar', 'orphan-sidecar'])('holds back a replacement after a %s edit', async (kind) => {
    const w = make()
    const meta = filesUnder(w.claude).find((path) => path.endsWith(SUB_META))
    if (meta === undefined) throw new Error('fixture sidecar missing')
    if (kind === 'new-sidecar') rmSync(meta)
    else rmSync(meta.replace(/\.meta\.json$/, '.jsonl'))
    const index = await w.scan()
    const store = await CopyStore.open(nodeStorageDisk(), w.storage)
    await store.copy(files, planOf(w, index))
    const root = absPath(claudeLog(w))
    const before = store.copyOf(root)
    appendFileSync(root, next(REPO))
    const plan = planOf(w, await w.scan(index))
    expect(ofRun(plan, CLAUDE_MAIN)).toBeGreaterThan(0)
    writeFileSync(meta, JSON.stringify({ worktreePath: CLIENT }))
    const result = await store.copy(files, plan)
    expect(result.skipped).toContainEqual({ original: meta, why: 'changed' })
    expect(store.copyOf(root)).toEqual(before)
    expect(ofRun(planOf(w, await w.scan()), CLAUDE_MAIN)).toBe(0)
  })

  it('keeps a second store from staging over the first store', async () => {
    const w = make()
    const disk = nodeStorageDisk()
    const index = await w.scan()
    const onlyRun = (): CopyPlan => {
      const plan = planOf(w, index)
      return { ...plan, files: plan.files.filter((file) => file.runId === CLAUDE_MAIN) }
    }
    const first = await CopyStore.open(disk, w.storage)
    await first.copy(files, onlyRun())
    const root = absPath(claudeLog(w))
    const meta = absPath(filesUnder(w.claude).find((p) => p.endsWith(SUB_META)) ?? '')
    appendFileSync(root, next(REPO))
    appendFileSync(meta, ' ')
    await w.scan(index)
    const plan = onlyRun()
    const stop = new AbortController()
    let markCreated!: () => void
    let resumeSecond!: () => void
    const created = new Promise<void>((resolve) => { markCreated = resolve })
    const resume = new Promise<void>((resolve) => { resumeSecond = resolve })
    const second = await CopyStore.open({
      ...disk,
      async create(path, bytes) {
        await disk.create(path, bytes)
        if (path.includes(MAIN_ID + '.jsonl') && path.endsWith('.partial')) {
          markCreated()
          await resume
        }
      },
    }, w.storage)
    let concurrent: Promise<unknown> | undefined
    try {
      const result = await first.copy({
        ...files,
        async readRange(path, offset, length) {
          if (path === meta && concurrent === undefined) {
            concurrent = second.copy(files, plan, { signal: stop.signal }).catch((error: unknown) => error)
            await Promise.race([created, new Promise<void>((resolve) => setTimeout(resolve, 100))])
          }
          return files.readRange(path, offset, length)
        },
      }, plan)
      expect(result.copiedFiles).toBe(2)
    } finally {
      stop.abort()
      resumeSecond()
      await concurrent
    }
    const reopened = await CopyStore.open(disk, w.storage)
    const copy = reopened.copyOf(root)
    expect(copy).not.toBeNull()
    if (copy !== null) expect(Buffer.from(await reopened.readCopy(copy, 0, copy.sizeBytes))).toEqual(readFileSync(root))
  })

  it('never lets a rewritten start land, and the next copy scan excludes it', async () => {
    const w = make()
    const main = claudeLog(w)
    const index = await w.scan(undefined, { verifyCopyContents: false })
    const mtime = statSync(main).mtimeMs
    writeFileSync(main, readFileSync(main, 'utf8').replaceAll(REPO, CLIENT) + next(REPO))
    utimesSync(main, new Date(mtime + 2000), new Date(mtime + 2000))

    await w.scan(index, { verifyCopyContents: false })
    expect(await landed(w, planOf(w, index), MAIN_ID)).toEqual([])
    rmSync(w.storage, { recursive: true, force: true })
    await w.scan(index)
    const plan = planOf(w, index)
    expect(plan).toEqual(planOf(w, await w.scan()))
    expect(ofRun(plan, CLAUDE_MAIN)).toBe(0)
    expect(await landed(w, plan, MAIN_ID)).toEqual([])
  })
})

/** The disk, where `op` on a path ending in `end` is refused. */
function refusing(op: 'stat' | 'list' | 'readRange', end: string): FileAccess {
  const refuse = (at: string, path: string): Promise<never> | null =>
    at === op && path.replaceAll('\\', '/').endsWith(end) ? Promise.reject(FileAccessError.permissionDenied(absPath(path))) : null
  return {
    stat: (path) => refuse('stat', path) ?? files.stat(path),
    list: (dir) => refuse('list', dir) ?? files.list(dir),
    readRange: (path, offset, length) => refuse('readRange', path) ?? files.readRange(path, offset, length),
  }
}

/** The index as the next launch finds it. */
const reloaded = (index: ScanIndex): ScanIndex => ScanIndex.fromSnapshot(scanIndexSnapshotOf(JSON.parse(JSON.stringify(index.snapshot()))))

const SUB_LOG = 'agent-a0000000000000101.jsonl'
const SUB_META = 'agent-a0000000000000101.meta.json'
const AGY_SUB = `${SUB_ID}/.system_generated/logs/transcript_full.jsonl`

describe('a file of a run that is there but cannot be read', () => {
  it.each<[string, 'stat' | 'list' | 'readRange', string, RunId, string]>([
    ['a sub-agent log that cannot be looked at', 'stat', SUB_LOG, CLAUDE_MAIN, MAIN_ID],
    ['a sub-agent log that cannot be opened', 'readRange', SUB_LOG, CLAUDE_MAIN, MAIN_ID],
    ['a folder of sub-agent logs that cannot be listed', 'list', `${MAIN_ID}/subagents`, CLAUDE_MAIN, MAIN_ID],
    ['a meta file that cannot be looked at', 'stat', SUB_META, CLAUDE_MAIN, MAIN_ID],
    ['a meta file that cannot be opened', 'readRange', SUB_META, CLAUDE_MAIN, MAIN_ID],
    ['an Antigravity sub-agent log that cannot be looked at', 'stat', AGY_SUB, AGY_RUN, ROOT_ID],
    ['an Antigravity sub-agent log that cannot be opened', 'readRange', AGY_SUB, AGY_RUN, ROOT_ID],
  ])('holds the whole run back until it can be: %s', async (_name, op, end, run, id) => {
    const w = make()
    const whole = planOf(w, await w.scan())
    expect(ofRun(whole, run)).toBeGreaterThan(1)
    for (const verifyCopyContents of [true, false]) {
      // Cold, and by an index that had read it before the refusal.
      for (const index of [undefined, await w.scan()]) {
        const held = await w.scan(index, { files: refusing(op, end), verifyCopyContents })
        const plan = planOf(w, held)
        const known = index !== undefined && op === 'readRange' && !verifyCopyContents
        // A metadata-only scan opens no file whose size and time are the same.
        if (!known) {
          expect(ofRun(plan, run)).toBe(0)
          expect(plan.unchecked.files).toBeGreaterThan(0)
          expect(await landed(w, plan, id)).toEqual([])
          await w.scan(held, { files: refusing(op, end), verifyCopyContents })
          expect(ofRun(planOf(w, held), run)).toBe(0)
          expect(planOf(w, reloaded(held))).toEqual(planOf(w, held))
        }
        await w.scan(held, { verifyCopyContents })
        expect(planOf(w, held)).toEqual(whole)
      }
    }
  })

  it('holds a run back when a known sub-agent log grew and could not be opened', async () => {
    const w = make()
    const index = await w.scan(undefined, { verifyCopyContents: false })
    const sub = filesUnder(w.claude).find((p) => p.endsWith(SUB_LOG))
    if (sub === undefined) throw new Error('fixture sub-agent is missing')
    appendFileSync(sub, `${JSON.stringify({ type: 'future-record', cwd: CLIENT })}\n`)
    await w.scan(index, { files: refusing('readRange', SUB_LOG), verifyCopyContents: false })
    expect(ofRun(planOf(w, index), CLAUDE_MAIN)).toBe(0)
    expect(await landed(w, planOf(w, index), MAIN_ID)).toEqual([])
    await w.scan(index, { verifyCopyContents: false })
    expect(planOf(w, index)).toEqual(planOf(w, await w.scan()))
    expect(planOf(w, index).excluded.files).toBeGreaterThan(1)
  })

  it('lets a run go again when its known sub-agent log grew while it could not be looked at', async () => {
    const w = make()
    const index = await w.scan(undefined, { verifyCopyContents: false })
    const sub = filesUnder(w.claude).find((p) => p.endsWith(SUB_LOG))
    if (sub === undefined) throw new Error('fixture sub-agent is missing')
    appendFileSync(sub, `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: AT })}\n`)
    await w.scan(index, { files: refusing('stat', SUB_LOG), verifyCopyContents: false })
    expect(ofRun(planOf(w, index), CLAUDE_MAIN)).toBe(0)
    await w.scan(index, { verifyCopyContents: false })
    expect(planOf(w, index)).toEqual(planOf(w, await w.scan()))
    expect(ofRun(planOf(w, index), CLAUDE_MAIN)).toBeGreaterThan(1)
  })

  it.each([0, 1])('finishes the scan when the root log grew and a sub-agent log is refused after %i looks', async (looks) => {
    const w = make()
    const index = await w.scan()
    appendFileSync(claudeLog(w), `${JSON.stringify({ type: 'system', sessionId: MAIN_ID, cwd: REPO, timestamp: AT })}\n`)
    let left = looks
    const refused = refusing('stat', SUB_LOG)
    const late: FileAccess = { ...files, stat: (path) => (path.endsWith(SUB_LOG) && left-- > 0 ? files.stat(path) : refused.stat(path)) }
    await w.scan(index, { files: late })
    expect(ofRun(planOf(w, index), CLAUDE_MAIN)).toBe(0)
    expect(ofRun(planOf(w, index), CODEX_RUN)).toBeGreaterThan(0)
  })

  it('holds a run back while one of its files waits to be read into it', async () => {
    const w = make()
    const snapshot = (await w.scan()).snapshot()
    const sub = snapshot.files.find((f) => f.path.endsWith(SUB_LOG))?.path
    if (sub === undefined) throw new Error('fixture sub-agent is missing')
    const entries = snapshot.entries.map((e) => ({ ...e, fileFingerprints: e.fileFingerprints.filter((f) => f.path !== sub) }))
    const waiting = [{ path: sub, runId: CLAUDE_MAIN }]
    expect(ofRun(copyPlanOf({ ...snapshot, entries, waiting }, w.sources, [{ folder: 'home', path: w.home }], PATTERNS), CLAUDE_MAIN)).toBe(0)
  })

  it('says once that a log cannot be read, and leaves other runs alone', async () => {
    const w = make()
    const index = ScanIndex.fromSnapshot(null)
    const { problems } = await index.update(refusing('stat', SUB_LOG), hostWith(AGY_ROWS), w.sources, { now: NOW, mode: 'incremental' })
    expect(problems.filter((p) => p.path.endsWith(SUB_LOG))).toHaveLength(1)
    expect(ofRun(planOf(w, index), CODEX_RUN)).toBeGreaterThan(0)
    expect(ofRun(planOf(w, index, []), CLAUDE_MAIN)).toBeGreaterThan(0)
  })
})

describe('Antigravity, where the folder is easy to miss', () => {
  it('counts the last history line before its newline is written', async () => {
    const w = make()
    writeHistory(w, [named(REPO, 1)])
    appendFileSync(join(w.agy, 'history.jsonl'), JSON.stringify({ display: 'x', ...named(CLIENT, 2) }))
    const plan = planOf(w, await w.scan())
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
  })

  it.each([true, false])('protects the root at depth 2 (parent row present: %s)', async (present) => {
    const w = make()
    const deep = '00000000-0000-4000-8000-0000000000e8'
    const logs = (id: string): string => join(w.agy, 'brain', id, '.system_generated', 'logs')
    mkdirSync(logs(deep), { recursive: true })
    writeFileSync(join(logs(deep), 'transcript_full.jsonl'), readFileSync(join(logs(SUB_ID), 'transcript_full.jsonl')))
    const row = (folder: string): AgySummaryRow => ({ conversationId: deep, workspaceUris: [uri(folder)], parentConversationId: SUB_ID, nestingDepth: 2, agentName: 'research' })
    const index = await w.scan(undefined, { host: hostWith([...AGY_ROWS, row(REPO)]) })
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(3)
    const moved = hostWith([...AGY_ROWS.filter((r) => present || r.conversationId !== SUB_ID), row(CLIENT)])
    for (const from of [index, undefined]) {
      const plan = planOf(w, await w.scan(from, { host: moved }))
      expect(ofRun(plan, AGY_RUN)).toBe(0)
      expect(ofRun(plan, CODEX_RUN)).toBeGreaterThan(0)
      if (present) expect(plan.excluded.files).toBeGreaterThanOrEqual(3)
      expect(await landed(w, plan, ROOT_ID)).toEqual([])
    }
  })

  it.each(['stat', 'readRange', 'list'] as const)('holds a cold source back for an unresolved child when %s is refused', async (method) => {
    const w = make()
    const deep = '00000000-0000-4000-8000-0000000000e8'
    const dir = join(w.agy, 'brain', deep, '.system_generated', 'logs')
    mkdirSync(dir, { recursive: true })
    const child = join(dir, 'transcript_full.jsonl')
    writeFileSync(child, readFileSync(join(w.agy, 'brain', SUB_ID, '.system_generated', 'logs', 'transcript_full.jsonl')))
    const host = hostWith([
      ...AGY_ROWS.filter((row) => row.conversationId !== SUB_ID),
      { conversationId: deep, workspaceUris: [uri(CLIENT)], parentConversationId: SUB_ID, nestingDepth: 2, agentName: 'research' },
    ])
    const access = refusing(method, method === 'list' ? join(deep, '.system_generated', 'logs') : relative(w.agy, child))
    const sources = w.sources.map((source) => method === 'list' && source.runner === 'agy' ? { ...source, runner: 'mixed' as const } : source)
    const index = ScanIndex.fromSnapshot(null)
    await index.update(access, host, sources, { now: NOW, mode: 'incremental' })
    const plan = planOf(w, index)
    expect(ofRun(plan, AGY_RUN)).toBe(0)
    expect(ofRun(plan, CODEX_RUN)).toBeGreaterThan(0)
    expect(await landed(w, plan, ROOT_ID)).toEqual([])
    expect(planOf(w, reloaded(index))).toEqual(plan)
    const resolved = hostWith([...AGY_ROWS, {
      conversationId: deep, workspaceUris: [uri(REPO)], parentConversationId: SUB_ID, nestingDepth: 2, agentName: 'research',
    }])
    await index.update(files, resolved, sources, { now: NOW, mode: 'incremental' })
    expect(ofRun(planOf(w, index), AGY_RUN)).toBe(3)
  })

  it.each(['stat', 'readRange', 'missing child', 'missing directory', 'resolved parent'] as const)(
    'holds back an Antigravity child with %s',
    async (fault) => {
      const w = make()
      const middle = '00000000-0000-4000-8000-0000000000e8'
      const deep = '00000000-0000-4000-8000-0000000000e9'
      const logs = (id: string): string => join(w.agy, 'brain', id, '.system_generated', 'logs')
      const child = join(logs(deep), 'transcript_full.jsonl')
      const inaccessible = fault === 'stat' || fault === 'readRange'
      if (fault !== 'missing directory' && fault !== 'resolved parent') mkdirSync(logs(deep), { recursive: true })
      if (inaccessible) writeFileSync(child, readFileSync(join(logs(SUB_ID), 'transcript_full.jsonl')))
      const host = hostWith([
        ...AGY_ROWS.filter((row) => fault === 'resolved parent' || row.conversationId !== SUB_ID),
        ...(inaccessible ? [{ conversationId: middle, workspaceUris: [uri(REPO)], parentConversationId: SUB_ID, nestingDepth: 2, agentName: 'research' }] : []),
        { conversationId: deep, workspaceUris: [uri(CLIENT)], parentConversationId: inaccessible ? middle : SUB_ID, nestingDepth: inaccessible ? 3 : 2, agentName: 'research' },
      ])
      const access = inaccessible ? refusing(fault, relative(w.agy, child)) : files
      for (const from of [undefined, await w.scan()]) {
        const index = await w.scan(from, { host, files: access })
        const plan = planOf(w, index)
        expect(ofRun(plan, AGY_RUN)).toBe(0)
        expect(ofRun(plan, CODEX_RUN)).toBeGreaterThan(0)
        expect(await landed(w, plan, ROOT_ID)).toEqual([])
        expect(planOf(w, reloaded(index))).toEqual(plan)
        await w.scan(index)
        expect(ofRun(planOf(w, index), AGY_RUN)).toBe(2)
      }
    },
  )

  it.each(['incremental', 'cold'] as const)('keeps a surviving Antigravity run eligible after pruning on a %s scan', async (mode) => {
    const w = make()
    const prunedRoot = '00000000-0000-4000-8000-0000000000e8'
    const prunedChild = '00000000-0000-4000-8000-0000000000e9'
    const logs = (id: string): string => join(w.agy, 'brain', id, '.system_generated', 'logs')
    for (const [id, template] of [[prunedRoot, ROOT_ID], [prunedChild, SUB_ID]] as const) {
      mkdirSync(logs(id), { recursive: true })
      cpSync(join(logs(template), 'transcript_full.jsonl'), join(logs(id), 'transcript_full.jsonl'))
    }
    const host = hostWith([
      ...AGY_ROWS,
      { conversationId: prunedRoot, workspaceUris: [uri(REPO)], parentConversationId: '', nestingDepth: 0, agentName: '' },
      { conversationId: prunedChild, workspaceUris: [uri(REPO)], parentConversationId: prunedRoot, nestingDepth: 1, agentName: 'research' },
    ])
    const index = await w.scan(undefined, { host })
    const pruned = runId(`agy:${prunedRoot}`)
    expect(ofRun(planOf(w, index), pruned)).toBe(2)
    for (const id of [prunedRoot, prunedChild]) rmSync(join(w.agy, 'brain', id), { recursive: true })

    const first = await w.scan(mode === 'incremental' ? index : undefined, { host })
    for (const scanned of [first, await w.scan(reloaded(first), { host })]) {
      const plan = planOf(w, scanned)
      expect(ofRun(plan, AGY_RUN)).toBe(2)
      expect(ofRun(plan, pruned)).toBe(0)
      expect(ofRun(plan, CODEX_RUN)).toBeGreaterThan(0)
      expect(planOf(w, reloaded(scanned))).toEqual(plan)
    }
    expect(await landed(w, planOf(w, first), ROOT_ID)).toHaveLength(1)
  })

  it('leaves parents that go round in a circle tied to no run', async () => {
    const w = make()
    const host = hostWith([
      { conversationId: ROOT_ID, workspaceUris: [uri(REPO)], parentConversationId: SUB_ID, nestingDepth: 1, agentName: '' },
      { conversationId: SUB_ID, workspaceUris: [uri(REPO)], parentConversationId: ROOT_ID, nestingDepth: 1, agentName: '' },
    ])
    expect(ofRun(planOf(w, await w.scan(undefined, { host })), AGY_RUN)).toBe(0)
  })

  it('holds a cold scan back when the summaries cannot be read, whatever history says', async () => {
    const w = make()
    writeHistory(w, [named(REPO, 1)])
    const host = { ...hostWith([]), agySummaries: () => Promise.reject(new Error('locked')) }
    expect(ofRun(planOf(w, await w.scan(undefined, { host })), AGY_RUN)).toBe(0)
  })
})
