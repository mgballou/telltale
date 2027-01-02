/**
 * The storage folder's own list of what it holds, `manifest.json`. A copy's source file may be
 * pruned, and then this is all that says where the copy came from and which folders its session
 * named, so never-copy and delete go on working.
 *
 * Its first line is the whole list. A copy pass adds a line for each change, so that one more
 * file costs the same however many are listed, and writes the list whole again when it ends. A
 * stop can cut the last line short: that change never happened, and the lines before it hold.
 */

import { isRecord } from '../head.js'
import type { AbsPath, Instant, RunId, SourceId } from '../primitives.js'
import type { RunnerKind } from '../runner.js'

export const MANIFEST_NAME = 'manifest.json'
export const MANIFEST_FORMAT = 1
/** What a file is called while it is written. */
export const PARTIAL = '.partial'

export interface StoredCopy {
  /** Where it is under the storage folder, `/` between parts. */
  readonly stored: string
  readonly original: AbsPath
  readonly sourceId: SourceId
  readonly runner: RunnerKind
  readonly runId: RunId | null
  readonly cwds: readonly AbsPath[]
  /** The copy's bytes. */
  readonly sizeBytes: number
  /** The original's time when copied. */
  readonly mtimeMs: Instant
  /** The digest verified at publication, absent in older manifests. */
  readonly copyDigest?: string
  /** False while the copy is being written, or when the file is not as listed. */
  readonly complete: boolean
}

interface Manifest {
  readonly copies: readonly StoredCopy[]
  /** Unpublished or superseded files to remove before the next mutation. */
  readonly cleanup: readonly string[]
  /** `whole`: one line. `lines`: changes follow it. `cut`: the last one is cut short, so nothing may be added after it. */
  readonly list: 'whole' | 'lines' | 'cut'
}

/** What tells two originals apart: the path, with `/` between its parts. */
export const keyOf = (path: string): string => path.replaceAll('\\', '/')

export function encodeManifest(copies: Iterable<StoredCopy>, cleanup: readonly string[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ format: MANIFEST_FORMAT, copies: [...copies], cleanup, exactCleanup: true }))
}

/** One change, as a line for the end of the list: rows that join it or replace their original's row, and the new cleanup. */
export function encodeChange(copies: readonly StoredCopy[], cleanup: readonly string[]): Uint8Array {
  return new TextEncoder().encode(`\n${JSON.stringify({ copies, cleanup })}`)
}

const isRow = (v: unknown): v is StoredCopy => {
  if (!isRecord(v)) return false
  const cwds = v['cwds']
  return (
    ['stored', 'original', 'sourceId', 'runner'].every((k) => typeof v[k] === 'string') &&
    (v['runId'] === null || typeof v['runId'] === 'string') &&
    Array.isArray(cwds) &&
    cwds.every((c) => typeof c === 'string') &&
    typeof v['sizeBytes'] === 'number' &&
    typeof v['mtimeMs'] === 'number' &&
    (v['copyDigest'] === undefined || typeof v['copyDigest'] === 'string') &&
    typeof v['complete'] === 'boolean'
  )
}

const isPaths = (v: unknown): v is string[] => Array.isArray(v) && v.every((path) => typeof path === 'string')

/** `undefined` when the text is not JSON. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `null` when the bytes are not a manifest of this format. */
export function decodeManifest(bytes: Uint8Array): Manifest | null {
  const text = new TextDecoder().decode(bytes)
  const whole = parse(text)
  const [first = '', ...lines] = whole === undefined ? text.split('\n') : []
  const base = whole ?? parse(first)
  if (!isRecord(base)) return null
  const copies = base['copies']
  const listed = base['cleanup'] ?? []
  if (base['format'] !== MANIFEST_FORMAT || !Array.isArray(copies) || !copies.every(isRow) || !isPaths(listed)) return null
  // Older manifests record base names and implicitly include their staging paths.
  const exactCleanup = base['exactCleanup']
  if (exactCleanup !== undefined && exactCleanup !== true) return null
  let cleanup = exactCleanup === true ? listed : listed.flatMap((path) => [path + PARTIAL, path])
  if (lines.length === 0) return { copies, cleanup, list: 'whole' }

  const rows = new Map(copies.map((row) => [keyOf(row.original), row]))
  for (const [i, line] of lines.entries()) {
    const change = parse(line)
    if (change === undefined && i === lines.length - 1) return { copies: [...rows.values()], cleanup, list: 'cut' }
    if (!isRecord(change)) return null
    const { copies: changed, cleanup: next } = change
    if (!Array.isArray(changed) || !changed.every(isRow) || !isPaths(next)) return null
    for (const row of changed) rows.set(keyOf(row.original), row)
    cleanup = next
  }
  return { copies: [...rows.values()], cleanup, list: 'lines' }
}
