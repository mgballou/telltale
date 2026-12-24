/**
 * Which files a copy takes, and how many bytes: worked out from the scan index alone, with no
 * disk read.
 *
 * A run is one unit. When a pattern matches any of its files, by path or by a folder its
 * records name, none of them is copied: a session's transcript holds what its sub-agents were
 * asked and what they answered.
 *
 * A log never read into an entry has no verified prefix to copy. Once there is a pattern,
 * a file whose records name no folder is held back too. A held-back root holds back
 * its run, and so does any file that names a folder the index could not read, and any file of
 * the run that is not in its entry because it could not be read.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import type { AbsPath, Instant, RunId, SourceId } from '../primitives.js'
import type { RunnerKind } from '../runner.js'
import type { ScanIndexSnapshot } from '../scan-index.js'
import type { LogFile, Source } from '../types/source.js'
import { claudeMetaPathOf } from '../claude-head.js'
import type { StorageHome } from './layout.js'
import { storedPathOf } from './layout.js'
import { neverCopyMatcher } from './patterns.js'

export interface CopyCheck {
  readonly original: AbsPath
  readonly sizeBytes: number
  readonly mtimeMs: Instant | null
  readonly copyDigest: string | null
  readonly sourceSizeBytes?: number
}

export interface CopyFile {
  readonly original: AbsPath
  readonly sourceId: SourceId
  readonly runner: RunnerKind
  readonly runId: RunId | null
  readonly cwds: readonly AbsPath[]
  /** Where it goes under the storage folder, `/` between parts. */
  readonly stored: string
  /** The bytes the index has read, which is all a copy takes. */
  readonly sizeBytes: number
  /** Physical size seen by the scan, including any incomplete trailing line. */
  readonly sourceSizeBytes: number
  readonly copyDigest: string | null
  readonly mtimeMs: Instant
  /** Its meta file's bytes; 0 where there is none. */
  readonly metaBytes: number
  readonly metaMtimeMs: Instant | null
  readonly metaDigest: string | null
  /** Sidecars that inform the exclusion decision but have no file to publish. */
  readonly metadataChecks?: readonly CopyCheck[]
}

export interface CopyTally {
  readonly files: number
  readonly bytes: number
}

export interface CopyPlan {
  readonly files: readonly CopyFile[]
  /** `StoragePolicy.estimatedCopyBytes`: what a copy of `files` takes. */
  readonly estimatedCopyBytes: number
  /** Matched by a pattern. */
  readonly excluded: CopyTally
  /** Logs skipped before copying because the index never read them. */
  readonly unread?: readonly AbsPath[]
  /** Held back because their contents or folders are unknown. */
  readonly unchecked: CopyTally
}

interface Placed {
  readonly log: LogFile
  readonly runId: RunId | null
  readonly isRoot: boolean
  readonly read: boolean
}

function placedFiles(snapshot: ScanIndexSnapshot): readonly Placed[] {
  const inRun = new Map<AbsPath, { readonly runId: RunId; readonly isRoot: boolean }>()
  for (const e of snapshot.entries) {
    for (const f of e.fileFingerprints) inRun.set(f.path, { runId: e.runId, isRoot: f.path === e.rootFilePath })
  }
  const waiting = new Map(snapshot.waiting.map((w) => [w.path, w.runId]))
  return snapshot.files.map((log) => {
    const run = inRun.get(log.path)
    return run === undefined
      ? { log, runId: waiting.get(log.path) ?? null, isRoot: false, read: false }
      : { log, runId: run.runId, isRoot: run.isRoot, read: true }
  })
}

const emptyDigest = bytesToHex(sha256(new Uint8Array(0)))

const unitOf = (file: Placed): string => file.runId ?? file.log.path

/** The run of each file that has one, read or waiting. */
export function runsOf(snapshot: ScanIndexSnapshot): ReadonlyMap<AbsPath, RunId> {
  return new Map(placedFiles(snapshot).flatMap((f) => (f.runId === null ? [] : [[f.log.path, f.runId] as const])))
}

/** Include sidecars whose transcripts no longer exist when checking a run or listing old copies. */
export function logMatches(log: LogFile, matches: (value: string) => boolean): boolean {
  return matches(log.path) || log.cwds.some(matches) ||
    (log.runner === 'claude_code' && log.isSubAgentFile && log.metaBytes > 0 && matches(claudeMetaPathOf(log.path))) ||
    log.orphanMeta?.some((meta) => matches(meta.path) || meta.cwds.some(matches)) === true
}

export function copyPlanOf(
  snapshot: ScanIndexSnapshot,
  sources: readonly Source[],
  homes: readonly StorageHome[],
  excludePatterns: readonly string[],
): CopyPlan {
  const matches = neverCopyMatcher(excludePatterns)
  const bySource = new Map(sources.map((s) => [s.id, s]))
  const placed = placedFiles(snapshot).filter((f) => bySource.has(f.log.sourceId))
  const known = (f: Placed): boolean => excludePatterns.length === 0 || (f.read && f.log.cwds.length > 0)

  const matched = new Set<string>()
  const unvouched = new Set<string>()
  const uncertainAgy = new Set<SourceId>()
  for (const f of placed) {
    if (logMatches(f.log, matches)) matched.add(unitOf(f))
    // Without a parent chain, any root in this source could contain the agent's answer.
    if (excludePatterns.length > 0 && f.log.runner === 'agy' && (f.log.hasUnresolvedAgyLineage === true || (f.log.isSubAgentFile && f.runId === null))) {
      uncertainAgy.add(f.log.sourceId)
    }
    const unreadFolder = f.log.hasUnreadCwd || f.log.orphanMeta?.some((meta) => meta.unread) === true
    if (((f.isRoot || !f.read) && !known(f)) || (excludePatterns.length > 0 && unreadFolder)) unvouched.add(unitOf(f))
  }

  const files: CopyFile[] = []
  const unread: AbsPath[] = []
  const excluded = { files: 0, bytes: 0 }
  const unchecked = { files: 0, bytes: 0 }
  let estimatedCopyBytes = 0
  for (const f of placed) {
    const { log } = f
    const bytes = log.byteOffset + log.metaBytes
    const uncertain = log.runner === 'agy' && uncertainAgy.has(log.sourceId)
    const held = matched.has(unitOf(f)) ? excluded : uncertain || !f.read || unvouched.has(unitOf(f)) || !known(f) ? unchecked : null
    if (held !== null) {
      if (!f.read && held === unchecked) unread.push(log.path)
      held.files += 1
      held.bytes += f.read ? bytes : log.sizeBytes + log.metaBytes
      continue
    }
    const source = bySource.get(log.sourceId)
    if (source === undefined) continue
    estimatedCopyBytes += bytes
    const metadataChecks: CopyCheck[] = []
    if (log.runner === 'claude_code' && log.isSubAgentFile && log.metaBytes === 0) {
      metadataChecks.push({ original: claudeMetaPathOf(log.path), sizeBytes: 0, mtimeMs: null, copyDigest: emptyDigest })
    }
    for (const meta of log.orphanMeta ?? []) {
      metadataChecks.push({
        original: meta.path, sizeBytes: meta.sizeBytes ?? 0,
        mtimeMs: meta.mtimeMs ?? null, copyDigest: meta.copyDigest ?? null,
      })
    }
    files.push({
      original: log.path,
      sourceId: log.sourceId,
      runner: log.runner,
      runId: f.runId,
      cwds: log.orphanMeta === undefined ? log.cwds : [...log.cwds, ...log.orphanMeta.flatMap((meta) => meta.cwds)],
      stored: storedPathOf(log.path, source, homes),
      sizeBytes: log.byteOffset,
      copyDigest: log.byteOffset === 0 ? emptyDigest : log.copyDigest,
      sourceSizeBytes: log.sizeBytes,
      mtimeMs: log.mtimeMs,
      metaBytes: log.metaBytes,
      metaMtimeMs: log.metaMtimeMs,
      metaDigest: log.metaDigest,
      ...(metadataChecks.length > 0 ? { metadataChecks } : {}),
    })
  }
  files.sort((a, b) => (a.original < b.original ? -1 : a.original > b.original ? 1 : 0))
  return { files, estimatedCopyBytes, excluded, unchecked, unread }
}
