/** The shared runs, in Postgres. The database's clock decides when a link has ended. */

import { createHash, randomBytes } from 'node:crypto'

import { canonicalOf, contentHashOf } from 'run-share'
import type { ShareSummary } from 'run-share'

import type { Database } from './database.js'

export interface SavedRun {
  /** False when the same run was already here. */
  readonly created: boolean
  readonly id: string
  readonly expiresAt: Date
  /** Null when the run was already here: only its first sender holds the token. */
  readonly deleteToken: string | null
}

export interface KeptRun {
  readonly id: string
  readonly expiresAt: Date
  /** The canonical JSON, as it was hashed. */
  readonly summary: string
}

export interface RunStore {
  save(summary: ShareSummary): Promise<SavedRun>
  find(id: string): Promise<KeptRun | null>
  remove(id: string, deleteToken: string): Promise<'removed' | 'wrong token' | 'gone'>
  /** Deletes the rows of ended links, and says how many. */
  sweep(): Promise<number>
}

/** 128 random bits: 22 letters, digits, dashes and underscores. */
const newId = (): string => randomBytes(16).toString('base64url')
const newToken = (): string => randomBytes(32).toString('base64url')

export const isRunId = (text: string): boolean => /^[A-Za-z0-9_-]{22}$/.test(text)

/** A token is 256 random bits, so a plain hash is enough: there is nothing to guess from. */
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Times to try again when a run ends or is deleted between two statements. */
const TRIES = 5

interface Row {
  readonly id: string
  readonly expires_at: Date
}

export function runStore(sql: Database, linkLifeSeconds: number): RunStore {
  return {
    async save(summary) {
      const canonical = canonicalOf(summary)
      const hash = contentHashOf(canonical)
      const deleteToken = newToken()
      for (let tried = 0; tried < TRIES; tried += 1) {
        // The unique index picks the one insert that wins. The update takes over a row whose
        // link has ended and that no sweep has reached; a live row makes it return nothing.
        const [written] = await sql<Row[]>`
          INSERT INTO runs (id, content_hash, summary, delete_token_hash, expires_at)
          VALUES (${newId()}, ${hash}, ${canonical}, ${tokenHash(deleteToken)},
                  now() + make_interval(secs => ${linkLifeSeconds}))
          ON CONFLICT (content_hash) DO UPDATE
            SET id = excluded.id, delete_token_hash = excluded.delete_token_hash,
                created_at = now(), expires_at = excluded.expires_at
            WHERE runs.expires_at <= now()
          RETURNING id, expires_at`
        if (written !== undefined) {
          return { created: true, id: written.id, expiresAt: written.expires_at, deleteToken }
        }
        const [kept] = await sql<Row[]>`
          SELECT id, expires_at FROM runs WHERE content_hash = ${hash} AND expires_at > now()`
        if (kept !== undefined) return { created: false, id: kept.id, expiresAt: kept.expires_at, deleteToken: null }
      }
      throw new Error('The run kept changing while it was being saved.')
    },

    async find(id) {
      const [row] = await sql<(Row & { readonly summary: string })[]>`
        SELECT id, expires_at, summary FROM runs WHERE id = ${id} AND expires_at > now()`
      return row === undefined ? null : { id: row.id, expiresAt: row.expires_at, summary: row.summary }
    },

    async remove(id, deleteToken) {
      const removed = await sql`
        DELETE FROM runs
        WHERE id = ${id} AND delete_token_hash = ${tokenHash(deleteToken)} AND expires_at > now()`
      if (removed.count > 0) return 'removed'
      const [kept] = await sql`SELECT 1 FROM runs WHERE id = ${id} AND expires_at > now()`
      return kept === undefined ? 'gone' : 'wrong token'
    },

    async sweep() {
      return (await sql`DELETE FROM runs WHERE expires_at <= now()`).count
    },
  }
}
