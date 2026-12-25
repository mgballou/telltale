// A saved source as the package's `Source`, with what the index holds for it and how its
// last scan went. `getSourcesView` reads only these, never the disk.

import { instant } from 'agent-logs'
import type { FileAccessReason, Source, SourceSummary, StoragePolicy } from 'agent-logs'

import type { SourcesView } from '../api'
import type { SourceEntry } from './config'
import { isRecoveredHistory } from './config'

/** How a source's last finished scan went. */
export interface SourceHealth {
  /** Files and folders below the root it could not read. */
  readonly unreadableFileCount: number
  /** Why the root itself could not be read; null when it could. */
  readonly rootError: FileAccessReason | null
}

export const HEALTHY: SourceHealth = { unreadableFileCount: 0, rootError: null }

/** `scanning` while a scan reads it; `error` when its root failed; `warning` for bad lines, unread files or recovered history. */
export function statusOf(
  summary: Pick<Source, 'malformedLineCount' | 'unreadableFileCount' | 'hasRecoveredHistory'>,
  health: SourceHealth,
  scanning: boolean,
): Source['status'] {
  if (scanning) return 'scanning'
  if (health.rootError !== null) return 'error'
  if (summary.malformedLineCount > 0 || summary.unreadableFileCount > 0 || summary.hasRecoveredHistory) return 'warning'
  return 'ok'
}

export function sourceOf(
  entry: SourceEntry,
  summary: SourceSummary | undefined,
  health: SourceHealth = HEALTHY,
  scanning = false,
): Source {
  const counted = {
    malformedLineCount: summary?.malformedLineCount ?? 0,
    unreadableFileCount: health.unreadableFileCount,
    hasRecoveredHistory: isRecoveredHistory(entry.rootPath),
  }
  return {
    id: entry.id,
    label: entry.label,
    runner: entry.runner,
    rootPath: entry.rootPath,
    fileCount: summary?.fileCount ?? 0,
    totalBytes: summary?.totalBytes ?? 0,
    minStartedAt: summary?.minStartedAt ?? null,
    maxEndedAt: summary?.maxEndedAt ?? null,
    lastScannedAt: entry.lastScannedAt === null ? null : instant(entry.lastScannedAt),
    ...counted,
    unknownEventCount: summary?.unknownEventCount ?? 0,
    status: statusOf(counted, health, scanning),
    // No plan-window readings are indexed yet, and no screen reads them.
    hasPlanWindow: false,
  }
}

/** The view, with the storage policy at its default: no copy kept, the estimate the sources' size. */
export function sourcesViewOf(
  sources: readonly Source[],
  current?: StoragePolicy,
  storedCopyBytesBySource: Readonly<Record<string, number>> = {},
): SourcesView {
  const storagePolicy: StoragePolicy = {
    keepCopy: current?.keepCopy ?? false,
    excludePatterns: current?.excludePatterns ?? [],
    estimatedCopyBytes: current?.estimatedCopyBytes ?? sources.reduce((n, s) => n + s.totalBytes, 0),
    storedCopyBytes: current?.storedCopyBytes ?? 0,
  }
  return { sourceLabelCount: new Set(sources.map((s) => s.label)).size, sources, storedCopyBytesBySource, storagePolicy }
}
