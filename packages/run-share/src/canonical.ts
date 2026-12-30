/**
 * One spelling for each summary, so the same run always has the same hash.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'

import type { ShareSummary } from './format.js'

/** The same value with every object's keys in order. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, held]) => [key, ordered(held)]),
  )
}

/** The summary as JSON with no spaces and its keys in order. */
export const canonicalOf = (summary: ShareSummary): string => JSON.stringify(ordered(summary))

/** SHA-256 of canonical JSON, as hex. */
export const contentHashOf = (canonical: string): string => bytesToHex(sha256(utf8ToBytes(canonical)))
