/** The scan index keeps every folder a file's records name, so never-copy can check each one. */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ScanIndex } from '../../src/scan-index.js'
import type { LogFile } from '../../src/types/source.js'
import { CLIENT, MAIN_ID, REPO, SLUG, world } from './fixture.js'
import type { World } from './fixture.js'

let open: World | null = null
afterEach(() => {
  open?.dispose()
  open = null
})
const make = (): World => (open = world())

const fileEnding = (index: ScanIndex, end: string): LogFile => {
  const found = index.snapshot().files.find((f) => f.path.endsWith(end))
  if (found === undefined) throw new Error(`no file ${end}`)
  return found
}

const line = (cwd: string): string =>
  `${JSON.stringify({ type: 'user', sessionId: MAIN_ID, cwd, timestamp: '2026-11-30T11:00:00.000Z', message: { role: 'user', content: 'next' } })}\n`

describe('LogFile.cwds', () => {
  it('holds the session’s folder for each runner', async () => {
    const index = await make().scan()
    for (const file of index.snapshot().files) expect(file.cwds.length, file.path).toBeGreaterThan(0)
    expect(fileEnding(index, `${MAIN_ID}.jsonl`).cwds).toEqual([REPO])
  })

  it('adds a folder the session moves into, read by a warm index', async () => {
    const w = make()
    const index = await w.scan()
    appendFileSync(join(w.claude, SLUG, `${MAIN_ID}.jsonl`), line(CLIENT))
    await w.scan(index)
    expect(fileEnding(index, `${MAIN_ID}.jsonl`).cwds).toEqual([REPO, CLIENT])
  })

  it('has it after a full read too', async () => {
    const w = make()
    appendFileSync(join(w.claude, SLUG, `${MAIN_ID}.jsonl`), line(CLIENT))
    const index = await w.scan()
    expect(fileEnding(index, `${MAIN_ID}.jsonl`).cwds).toEqual([REPO, CLIENT])
  })

  it('holds the size of a sub-agent’s meta file, and 0 where there is none', async () => {
    const w = make()
    const index = await w.scan()
    const meta = join(w.claude, SLUG, MAIN_ID, 'subagents', 'agent-a0000000000000101.meta.json')
    expect(fileEnding(index, 'agent-a0000000000000101.jsonl').metaBytes).toBe(readFileSync(meta).length)
    expect(fileEnding(index, `${MAIN_ID}.jsonl`).metaBytes).toBe(0)
  })

  it('leaves cwds empty when no record names a folder', async () => {
    const w = make()
    const path = join(w.claude, SLUG, '00000000-0000-4000-8000-000000000401.jsonl')
    writeFileSync(path, `${JSON.stringify({ type: 'user', sessionId: '00000000-0000-4000-8000-000000000401', timestamp: '2026-11-30T11:00:00.000Z', message: { role: 'user', content: 'hello' } })}\n`)
    const index = await w.scan()
    expect(fileEnding(index, '000000000401.jsonl').cwds).toEqual([])
  })
})
