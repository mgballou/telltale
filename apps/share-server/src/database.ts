/** The Postgres connection, and the plain SQL files that set up its tables. */

import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import postgres from 'postgres'

export type Database = postgres.Sql

const MIGRATIONS = new URL('../migrations/', import.meta.url)

/** Any fixed number: servers that start together take turns on it. */
const MIGRATION_LOCK = 7_265_011

export const connect = (url: string): Database =>
  postgres(url, {
    max: 10,
    connect_timeout: 10,
    // The driver prints notices by default. The server keeps its own log.
    onnotice: () => undefined,
  })

/** Runs each file in `migrations/` that this database has not had, in name order. */
export async function migrate(sql: Database): Promise<void> {
  const files = (await readdir(fileURLToPath(MIGRATIONS))).filter((name) => name.endsWith('.sql')).sort()
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`
    await tx`CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now())`
    const ran = new Set((await tx<{ name: string }[]>`SELECT name FROM migrations`).map((row) => row.name))
    for (const name of files) {
      if (ran.has(name)) continue
      await tx.unsafe(await readFile(new URL(name, MIGRATIONS), 'utf8'))
      await tx`INSERT INTO migrations (name) VALUES (${name})`
    }
  })
}
