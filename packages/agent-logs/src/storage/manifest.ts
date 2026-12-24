/**
 * The storage folder's own list of what it holds, `manifest.json`. A copy's source file may be
 * pruned, and then this is all that says where the copy came from and which folders its session
 * named, so never-copy and delete go on working.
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
}

export function encodeManifest(copies: Iterable<StoredCopy>, cleanup: readonly string[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ format: MANIFEST_FORMAT, copies: [...copies], cleanup, exactCleanup: true }))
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

/** `null` when the bytes are not a manifest of this format. */
export function decodeManifest(bytes: Uint8Array): Manifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const copies = parsed['copies']
  const cleanup = parsed['cleanup'] ?? []
  if (parsed['format'] !== MANIFEST_FORMAT || !Array.isArray(copies) || !copies.every(isRow) ||
      !Array.isArray(cleanup) || !cleanup.every((path): path is string => typeof path === 'string')) return null
  // Older manifests record base names and implicitly include their staging paths.
  const exactCleanup = parsed['exactCleanup']
  if (exactCleanup !== undefined && exactCleanup !== true) return null
  return { copies, cleanup: exactCleanup === true ? cleanup : cleanup.flatMap((path) => [path + PARTIAL, path]) }
}
