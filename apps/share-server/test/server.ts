import { randomBytes } from 'node:crypto'

import postgres from 'postgres'
import { inject } from 'vitest'

import type { Database } from '../src/database.js'
import { connect } from '../src/database.js'
import { startServer } from '../src/serve.js'
import type { Settings } from '../src/settings.js'

export interface TestServer {
  readonly url: string
  /** A second connection, to look at the rows and to age them. */
  readonly sql: Database
  readonly logged: Readonly<Record<string, string | number>>[]
  post(body: unknown, headers?: Record<string, string>): Promise<Response>
  stop(): Promise<void>
}

/** The whole server on a port of its own and a new database of its own. */
export async function testServer(change: Partial<Settings> = {}): Promise<TestServer> {
  const admin = postgres(inject('postgresUrl'), { max: 1 })
  const name = `share_test_${randomBytes(6).toString('hex')}`
  await admin.unsafe(`CREATE DATABASE ${name}`)
  const address = new URL(inject('postgresUrl'))
  address.pathname = `/${name}`
  const logged: Readonly<Record<string, string | number>>[] = []
  const settings: Settings = {
    databaseUrl: address.href, host: '127.0.0.1', port: 0, publicUrl: 'https://runs.example.com',
    linkLifeSeconds: 3_600, uploadsPerHour: 1_000, trustedProxies: 0, ...change,
  }
  const server = await startServer(settings, (line) => { logged.push(line) })
  const sql = connect(address.href)
  const url = `http://127.0.0.1:${String(server.port)}`
  return {
    url, sql, logged,
    post: (body, headers = {}) =>
      fetch(`${url}/runs`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers }),
    async stop() {
      await server.stop()
      await sql.end()
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)
      await admin.end()
    },
  }
}
