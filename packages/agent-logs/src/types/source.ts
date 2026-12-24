/**
 * Registered log sources, tracked files, projects, and storage policy.
 */

import type { AbsPath, Instant, ProjectId, SourceId } from '../primitives.js'
import type { RunnerKind } from '../runner.js'

/** One root folder registered by the user. */
export interface Source {
  readonly id: SourceId
  readonly label: string
  readonly runner: RunnerKind | 'mixed'
  readonly rootPath: AbsPath
  readonly fileCount: number
  readonly totalBytes: number
  readonly minStartedAt: Instant | null
  readonly maxEndedAt: Instant | null
  readonly lastScannedAt: Instant | null
  readonly malformedLineCount: number
  readonly unreadableFileCount: number
  readonly unknownEventCount: number
  readonly hasRecoveredHistory: boolean
  readonly status: 'ok' | 'scanning' | 'warning' | 'error'
  readonly hasPlanWindow: boolean
}

/** One `.jsonl` transcript or rollout file on disk. */
export interface LogFile {
  readonly path: AbsPath
  readonly sourceId: SourceId
  readonly runner: RunnerKind
  readonly sizeBytes: number
  readonly mtimeMs: Instant
  readonly byteOffset: number
  /** SHA-256 of the complete lines through byteOffset, and of the entire stream read. */
  readonly copyDigest: string | null
  readonly scanDigest: string | null
  readonly isSubAgentFile: boolean
  /**
   * Every distinct folder the session's records name, the first first; `[]` when none does.
   * For Antigravity they come from the summary row and `history.jsonl`, not the transcript.
   * A never-copy pattern is checked against each (`storage/plan.ts`).
   */
  readonly cwds: readonly AbsPath[]
  /** The session names a folder `cwds` lacks, because it could not be read: never-copy holds the run back. */
  readonly hasUnreadCwd: boolean
  /** An unreadable Antigravity path that could belong to any run in its source. */
  readonly hasUnresolvedAgyLineage?: boolean
  /** Copy exclusions from Claude sub-agent metadata left behind after its transcript vanished. */
  readonly orphanMeta?: readonly {
    readonly path: AbsPath
    readonly cwds: readonly AbsPath[]
    readonly unread: boolean
    readonly sizeBytes?: number
    readonly mtimeMs?: Instant
    readonly copyDigest?: string
  }[]
  /** Bytes of the `agent-<id>.meta.json` beside a Claude Code sub-agent file; 0 where there is none. */
  readonly metaBytes: number
  /** Scan-time mtime of that sidecar; null where there is none. */
  readonly metaMtimeMs: Instant | null
  readonly metaDigest: string | null
  readonly malformedLineCount: number
  readonly unknownEventCount: number
  readonly cachedAt: Instant
}

/** One repository folding worktrees into a single galaxy. */
export interface Project {
  readonly id: ProjectId
  readonly name: string
  readonly repoRoot: AbsPath | null
  readonly worktreePaths: readonly AbsPath[]
  readonly galaxyCenter: { readonly x: number; readonly y: number }
  readonly galaxyRadius: number
}

/** Optional duplication of external logs into app storage. */
export interface StoragePolicy {
  readonly keepCopy: boolean
  readonly excludePatterns: readonly string[]
  readonly estimatedCopyBytes: number
  readonly storedCopyBytes: number
}
