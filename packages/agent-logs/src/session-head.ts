import { instant } from './primitives.js'
import type { Instant } from './primitives.js'

export const HEAD_LINES = 50
export const HEAD_BYTES = 64 * 1024

export interface SessionHead { readonly cwd: string | null; readonly startedAt: Instant | null }

type JsonObject = Record<string, unknown>

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function objectOf(line: string): JsonObject | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  return isJsonObject(value) ? value : null
}

function timestampOf(value: unknown): Instant | null {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : instant(parsed)
}

export function readClaudeHead(lines: Iterable<string>): SessionHead | null {
  let startedAt: Instant | null = null
  const iterator = lines[Symbol.iterator]()
  for (let count = 0; count < HEAD_LINES; count += 1) {
    const next = iterator.next()
    if (next.done) break
    const line = next.value
    const record = objectOf(line)
    if (record === null) continue
    const timestamp = timestampOf(record['timestamp'])
    if (startedAt === null && timestamp !== null) startedAt = timestamp
    if (typeof record['cwd'] === 'string' && timestamp !== null) {
      return { cwd: record['cwd'], startedAt }
    }
  }
  return startedAt === null ? null : { cwd: null, startedAt }
}

export function readCodexHead(lines: Iterable<string>): SessionHead | null {
  const iterator = lines[Symbol.iterator]()
  for (let count = 0; count < HEAD_LINES; count += 1) {
    const next = iterator.next()
    if (next.done) break
    const line = next.value
    const record = objectOf(line)
    if (record?.['type'] !== 'session_meta') continue
    const payload = record['payload']
    if (!isJsonObject(payload)) return null
    const cwd = payload['cwd']
    const startedAt = timestampOf(record['timestamp'])
    if (typeof cwd !== 'string' || startedAt === null) return null
    return { cwd, startedAt }
  }
  return null
}
