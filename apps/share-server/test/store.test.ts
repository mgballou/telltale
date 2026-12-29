import { shareSummaryOf } from 'run-share'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { madeUpRun } from '../../../packages/run-share/test/made-up-run.js'
import { migrate } from '../src/database.js'
import { runStore } from '../src/store.js'
import type { TestServer } from './server.js'
import { testServer } from './server.js'

let server: TestServer
beforeAll(async () => { server = await testServer() })
afterAll(async () => { await server.stop() })

const summary = shareSummaryOf(madeUpRun())

it('runs on Postgres itself', async () => {
  const [row] = await server.sql`SELECT version() AS version`
  expect(row?.['version']).toMatch(/^PostgreSQL 1[89]/)
})

it('runs each migration once, even when servers start together', async () => {
  await server.sql`DROP TABLE runs, migrations`
  await Promise.all([migrate(server.sql), migrate(server.sql), migrate(server.sql)])
  expect((await server.sql`SELECT name FROM migrations`).map((row): unknown => row['name'])).toEqual(['0001_runs.sql'])
})

it('sweeps the rows of ended links and leaves the live ones', async () => {
  const store = runStore(server.sql, 3_600)
  const ended = await store.save(summary)
  const live = await store.save({ ...summary, wallMs: 1 })
  await server.sql`UPDATE runs SET expires_at = now() WHERE id = ${ended.id}`
  expect(await store.sweep()).toBe(1)
  expect((await server.sql`SELECT id FROM runs`).map((row): unknown => row['id'])).toEqual([live.id])
})

it('takes over an ended row once when twenty senders arrive at once', async () => {
  const store = runStore(server.sql, 3_600)
  const first = await store.save({ ...summary, wallMs: 2 })
  await server.sql`UPDATE runs SET expires_at = now() WHERE id = ${first.id}`
  const saved = await Promise.all(Array.from({ length: 20 }, () => store.save({ ...summary, wallMs: 2 })))
  expect(saved.filter((run) => run.created)).toHaveLength(1)
  expect(new Set(saved.map((run) => run.id)).size).toBe(1)
  expect(saved[0]?.id).not.toBe(first.id)
})
