// `SourcesTable`: one row per folder on the Sources
// screen, built on `Table` with `Input`, `Button`, `Badge` and `Modal`.
//
// Three things the props block below cannot carry come in `SourcesTableLiveProps`: each scanning source's
// progress from `scan-progress`, why a root could not be read (`folder missing`
// against `unreadable`, which `Source.status === 'error'` does not say), and whether a remove
// would also delete a stored copy (none exists yet).
//
// The Modal that confirms a remove lives here; `onRemoveSource`
// fires only once the person confirms.

import type { FileAccessReason, ScanProgress, Source, SourceId } from 'agent-logs'
import { useState, type KeyboardEvent } from 'react'

import { Badge, type BadgeTone } from '@/components/primitives/badge'
import { Button } from '@/components/primitives/button'
import { Input } from '@/components/primitives/input'
import { Modal } from '@/components/primitives/modal'
import { Table, type TableColumn } from '@/components/table/table'
import { APP_NAME } from '../app-name'

export interface SourcesTableProps {
  readonly sources: readonly Source[];
  readonly editingSourceId: SourceId | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onStartEditLabel: (sourceId: SourceId) => void;
  readonly onCommitLabel: (sourceId: SourceId, nextLabel: string) => void;
  readonly onCancelEditLabel: () => void;
  readonly onRescanSource: (sourceId: SourceId) => void;
  readonly onRemoveSource: (sourceId: SourceId) => void;
}

export interface SourcesTableLiveProps {
  /** The running scan's latest `scan-progress` per source. */
  readonly progress?: ReadonlyMap<SourceId, ScanProgress>;
  /** Why each errored source's root could not be read, from the last scan's `scan-problem`. */
  readonly rootErrors?: ReadonlyMap<SourceId, FileAccessReason>;
  /** Sources whose rescan was asked for and has not started yet: their rescan button spins. */
  readonly rescanning?: ReadonlySet<SourceId>;
  /** Bytes in complete stored copies, grouped by source id. */
  readonly storedCopyBytesBySource?: Readonly<Record<string, number>>;
}

// ---------------------------------------------------------------------------------------------
// Formats. Pure, so the test reads them without a DOM.

const RUNNER_NAMES: Readonly<Record<Source['runner'], string>> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  mixed: 'mixed',
}

export const runnerName = (runner: Source['runner']): string => RUNNER_NAMES[runner]

/** `2.4 GB`, `610 MB`, `48 KB`: decimal units, three figures at most. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  const shown = unit === 0 || value >= 10 ? String(Math.round(value)) : value.toFixed(1)
  return `${shown} ${units[unit] ?? 'B'}`
}

const COUNT = new Intl.NumberFormat('en-US')
export const formatCount = (n: number): string => COUNT.format(n)

const MONTH_DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const MONTH_DAY_YEAR = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

/** `Oct 23 – Nov 21`; the start carries its year when the two years differ. `–` when nothing is indexed. */
export function formatRange(start: number | null, end: number | null): string {
  if (start === null || end === null) return '–'
  const crossesYear = new Date(start).getFullYear() !== new Date(end).getFullYear()
  return `${(crossesYear ? MONTH_DAY_YEAR : MONTH_DAY).format(start)} – ${MONTH_DAY.format(end)}`
}

/** `just now`, `2 min ago`, `1 h ago`, `yesterday`, `4 days ago`, then the date. `never` before the first scan. */
export function formatLastScan(at: number | null, now: number): string {
  if (at === null) return 'never'
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${String(minutes)} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} h ago`
  const days = Math.floor(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 7) return `${String(days)} days ago`
  return MONTH_DAY_YEAR.format(at)
}

/** The longest end of a path that always shows (`\.claude\projects`). */
export const PATH_TAIL_CHARS = 24

/**
 * Splits a path into a head that may lose its end to an ellipsis and a tail that always shows: the
 * last two folders, or the last one when two run long. The cell lays them side by side, so the
 * path is cut in the middle at whatever width the column has.
 */
export function splitPath(path: string): { readonly head: string; readonly tail: string } {
  const cuts = [...path.matchAll(/[\\/]/g)].map((m) => m.index)
  for (const back of [2, 1]) {
    const at = cuts.at(-back)
    if (at !== undefined && at > 0 && path.length - at <= PATH_TAIL_CHARS) return { head: path.slice(0, at), tail: path.slice(at) }
  }
  return { head: path, tail: '' }
}

const plural = (n: number, one: string, many: string): string => `${formatCount(n)} ${n === 1 ? one : many}`

export interface StatusShown {
  readonly label: string
  readonly tone: BadgeTone
  readonly detail: string | undefined
}

/** What the status badge says for a source. */
export function statusOf(source: Source, progress: ScanProgress | undefined, rootError: FileAccessReason | undefined): StatusShown {
  switch (source.status) {
    case 'scanning': {
      let label = 'scanning…'
      if (progress !== undefined) {
        if (progress.bytesTotal !== null && progress.bytesTotal > 0) {
          label = `scanning… ${String(Math.min(99, Math.floor((progress.bytesDone / progress.bytesTotal) * 100)))}%`
        } else if (progress.filesTotal !== null && progress.filesTotal > 0 && progress.filesDone === progress.filesTotal) {
          // Its logs were opened ahead, while the scan works on a source before it.
          label = 'waiting its turn…'
        } else if (progress.filesTotal !== null) {
          label = `scanning… ${formatCount(progress.filesDone)}/${formatCount(progress.filesTotal)}`
        }
      }
      const detail =
        progress === undefined
          ? undefined
          : `${formatCount(progress.filesDone)} of ${progress.filesTotal === null ? '?' : formatCount(progress.filesTotal)} files read, ${formatCount(progress.runsIndexed)} runs indexed`
      return { label, tone: 'neutral', detail }
    }
    case 'error': {
      if (rootError === 'not-found') return { label: 'folder missing', tone: 'error', detail: `${source.rootPath} was not found` }
      return { label: 'unreadable', tone: 'error', detail: `${source.rootPath} could not be read${rootError === undefined ? '' : ` (${rootError})`}` }
    }
    case 'warning': {
      const parts: string[] = []
      if (source.malformedLineCount > 0) parts.push(plural(source.malformedLineCount, 'malformed line', 'malformed lines'))
      if (source.unreadableFileCount > 0) parts.push(plural(source.unreadableFileCount, 'unreadable file', 'unreadable files'))
      if (source.hasRecoveredHistory) parts.push('recovered history')
      return { label: parts[0] ?? 'warning', tone: 'warning', detail: parts.length > 1 ? parts.join(', ') : undefined }
    }
    case 'ok':
      if (source.lastScannedAt === null) return { label: 'not scanned yet', tone: 'neutral', detail: undefined }
      return { label: 'ok', tone: 'ok', detail: undefined }
  }
}

// ---------------------------------------------------------------------------------------------
// Cells.

function LabelEditor({ source, onCommit, onCancel }: { readonly source: Source; readonly onCommit: (label: string) => void; readonly onCancel: () => void }) {
  const [value, setValue] = useState(source.label)
  const [invalid, setInvalid] = useState(false)
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // The grid around the row moves its selection on arrows and Enter; the field keeps its keys.
    event.stopPropagation()
    if (event.key === 'Enter') {
      event.preventDefault()
      const next = value.trim()
      if (next === '') {
        setInvalid(true)
        return
      }
      onCommit(next)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
    }
  }
  return (
    <div className="w-full" data-testid="source-label-editor">
      <Input
        value={value}
        size="sm"
        autoFocus
        invalid={invalid}
        ariaLabel="Label"
        onChange={(next) => {
          setValue(next)
          setInvalid(false)
        }}
        onKeyDown={onKeyDown}
        onBlur={onCancel}
      />
    </div>
  )
}

function LabelPill({ source, onEdit }: { readonly source: Source; readonly onEdit: () => void }) {
  return (
    <button
      type="button"
      data-testid="source-label"
      aria-label={`Edit label for ${source.rootPath}`}
      title={source.label}
      className="group/label flex h-[26px] w-full cursor-default items-center justify-between gap-[var(--rx-space-sm)] rounded-sm border border-rx-border bg-rx-input px-[var(--rx-space-sm)] text-left font-mono text-data text-rx-fg hover:border-rx-border-strong focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-rx-focus"
      onClick={(event) => {
        event.stopPropagation()
        onEdit()
      }}
    >
      <span className="truncate">{source.label}</span>
      <span aria-hidden="true" className="shrink-0 text-rx-dim group-hover/label:text-rx-fg [tr:hover_&]:text-rx-fg">
        ✎
      </span>
    </button>
  )
}

/** Rescan and Remove: shown while the row is hovered, selected or holds focus. */
function RowActions({ source, rescanning, onRescan, onRemove }: { readonly source: Source; readonly rescanning: boolean; readonly onRescan: () => void; readonly onRemove: () => void }) {
  return (
    <div
      data-testid="source-actions"
      className="flex justify-end gap-[var(--rx-space-xs)] opacity-0 focus-within:opacity-100 [tr:hover_&]:opacity-100 [tr[data-selected=true]_&]:opacity-100"
    >
      <Button variant="icon" size="sm" ariaLabel={`Rescan ${source.rootPath}`} loading={rescanning} disabled={source.status === 'scanning'} onClick={onRescan}>
        ↻
      </Button>
      <Button variant="icon" size="sm" ariaLabel={`Remove ${source.rootPath}`} onClick={onRemove}>
        ×
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------

export function SourcesTable({
  sources,
  editingSourceId,
  loading = false,
  error = null,
  onStartEditLabel,
  onCommitLabel,
  onCancelEditLabel,
  onRescanSource,
  onRemoveSource,
  progress,
  rootErrors,
  rescanning,
  storedCopyBytesBySource,
  now = Date.now(),
}: SourcesTableProps & SourcesTableLiveProps & { readonly now?: number }) {
  const [removing, setRemoving] = useState<Source | null>(null)

  const columns: readonly TableColumn<Source>[] = [
    {
      id: 'label',
      header: 'label',
      width: '162px',
      renderCell: (s) =>
        s.id === editingSourceId ? (
          <LabelEditor
            source={s}
            onCommit={(next) => {
              onCommitLabel(s.id, next)
            }}
            onCancel={onCancelEditLabel}
          />
        ) : (
          <LabelPill
            source={s}
            onEdit={() => {
              onStartEditLabel(s.id)
            }}
          />
        ),
    },
    { id: 'runner', header: 'runner', width: '112px', renderCell: (s) => runnerName(s.runner) },
    {
      id: 'path',
      header: 'path',
      renderCell: (s) => {
        const { head, tail } = splitPath(s.rootPath)
        return (
          <span title={s.rootPath} data-testid="source-path" className="flex min-w-0">
            <span className="min-w-0 truncate">{head}</span>
            <span className="shrink-0">{tail}</span>
          </span>
        )
      },
    },
    // Before its first scan a folder's counts are unknown, not zero.
    { id: 'files', header: 'files', align: 'right', width: '80px', renderCell: (s) => (s.lastScannedAt === null && s.fileCount === 0 ? '–' : formatCount(s.fileCount)) },
    { id: 'size', header: 'size', align: 'right', width: '84px', renderCell: (s) => (s.lastScannedAt === null && s.totalBytes === 0 ? '–' : formatBytes(s.totalBytes)) },
    { id: 'range', header: 'range', width: '176px', renderCell: (s) => formatRange(s.minStartedAt, s.maxEndedAt) },
    {
      id: 'lastScan',
      header: 'last scan',
      width: '104px',
      renderCell: (s) => <span title={s.lastScannedAt === null ? undefined : new Date(s.lastScannedAt).toLocaleString()}>{formatLastScan(s.lastScannedAt, now)}</span>,
    },
    {
      id: 'status',
      header: 'status',
      width: '164px',
      renderCell: (s) => {
        const shown = statusOf(s, progress?.get(s.id), rootErrors?.get(s.id))
        return (
          <>
            <span data-testid="source-status" data-status={s.status}>
              <Badge label={shown.label} tone={shown.tone} {...(shown.detail === undefined ? {} : { detailTooltip: shown.detail })} />
            </span>
            {s.status === 'error' && shown.detail !== undefined ? (
              <span className="ml-1 text-micro text-bad" title={shown.detail} data-testid="source-error-detail">
                ({rootErrors?.get(s.id) ?? 'io'})
              </span>
            ) : null}
          </>
        )
      },
    },
    {
      id: 'storedCopy',
      header: 'stored',
      align: 'right',
      width: '86px',
      renderCell: (s) => <span data-testid={`source-stored-copy-${s.id}`}>{formatBytes(storedCopyBytesBySource?.[s.id] ?? 0)}</span>,
    },
    {
      id: 'actions',
      header: '',
      width: '64px',
      renderCell: (s) => (
        <RowActions
          source={s}
          rescanning={rescanning?.has(s.id) ?? false}
          onRescan={() => {
            onRescanSource(s.id)
          }}
          onRemove={() => {
            setRemoving(s)
          }}
        />
      ),
    },
  ]

  return (
    <div
      data-testid="sources-table"
      className="max-w-[1200px] overflow-hidden rounded-md border border-rx-border [&_td]:h-[42px] [&_td]:py-[7px] [&_tbody_tr:last-child_td]:border-b-0"
      style={{ height: sources.length === 0 && !loading ? 120 : undefined }}
    >
      <Table
        columns={columns}
        rows={sources}
        getRowId={(s) => s.id}
        rowTone={(s) => (s.status === 'error' ? 'error' : 'default')}
        emptyMessage="No log folders configured yet."
        loading={loading}
        error={error}
      />
      <Modal
        open={removing !== null}
        title="Remove this folder?"
        width="sm"
        onOpenChange={(open) => {
          if (!open) setRemoving(null)
        }}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setRemoving(null)
              }}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (removing !== null) onRemoveSource(removing.id)
                setRemoving(null)
              }}
            >
              Remove
            </Button>
          </>
        }
      >
        {removing === null ? null : (
          <div className="space-y-2 font-mono text-data text-rx-dim" data-testid="remove-source-dialog">
            <p>
              <span className="text-rx-fg">{removing.label}</span> · {runnerName(removing.runner)}
            </p>
            <p className="break-all">{removing.rootPath}</p>
            <p>
              {APP_NAME} forgets the {plural(removing.fileCount, 'file', 'files')} it read here. The folder and its logs stay as they are.
            </p>
          </div>
        )}
      </Modal>
    </div>
  )
}
