import { checkExcludePatterns } from 'agent-logs'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/primitives/button'
import { Checkbox } from '@/components/primitives/checkbox'
import { Input } from '@/components/primitives/input'
import { Modal } from '@/components/primitives/modal'

import type { ApiError, ReaderClient, StoragePolicyPreview } from '../../reader/api'
import { formatBytes } from '../SourcesTable'

export interface StoragePanelProps {
  readonly client: ReaderClient | null
  readonly keepCopy: boolean
  readonly excludePatterns: readonly string[]
  readonly estimatedCopyBytes: number
  readonly storedCopyBytes: number
  readonly copyProgress: { readonly bytesDone: number; readonly bytesTotal: number } | null
  /** Why the last background copy failed, or null. */
  readonly copyError: string | null
  /** Changes whenever the stored copies may have. An unsaved list is then previewed again. */
  readonly revision: number
  readonly onSaved: () => void
}

/** The list a preview answered for, and what it answered. A save sends exactly this list. */
interface PreviewedList {
  readonly patterns: readonly string[]
  readonly value: StoragePolicyPreview
}

const withInput = (patterns: readonly string[], input: string): readonly string[] =>
  input.trim() === '' ? patterns : [...patterns, input.trim()]

const saveError = (error: ApiError): string => {
  if (error.kind === 'storage-failed' || error.kind === 'internal') return error.why
  if (error.kind === 'copy-running') return 'App storage is being updated. Save again when it finishes.'
  return 'Could not save the storage policy.'
}

const exactByteAmount = (bytes: number): string => `${bytes.toLocaleString('en-US')} B (${formatBytes(bytes)})`

export function StoragePanel({
  client,
  keepCopy,
  excludePatterns,
  estimatedCopyBytes,
  storedCopyBytes,
  copyProgress,
  copyError,
  revision,
  onSaved,
}: StoragePanelProps) {
  const [draftKeepCopy, setDraftKeepCopy] = useState(keepCopy)
  const [draftPatterns, setDraftPatterns] = useState<readonly string[]>(excludePatterns)
  const [patternInput, setPatternInput] = useState('')
  const [preview, setPreview] = useState<PreviewedList | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingPattern, setConfirmingPattern] = useState(false)
  /** The reader refused the count in the dialog, which now shows a newer one. */
  const [recounted, setRecounted] = useState(false)
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const previewSequence = useRef(0)
  const savedPatternKey = excludePatterns.join('\0')
  const pendingBlank = patternInput.length > 0 && patternInput.trim() === ''
  const candidatePatterns = withInput(draftPatterns, patternInput)
  const checked = checkExcludePatterns(candidatePatterns)
  const invalidPattern = candidatePatterns.some((pattern) => pattern.includes('\0'))
  const validation = pendingBlank || !checked.ok ? 'A never-copy pattern cannot be blank.' : invalidPattern ? 'A never-copy pattern cannot contain a null character.' : null
  const changedPatterns = checked.ok && JSON.stringify(checked.patterns) !== JSON.stringify(excludePatterns)
  const busy = saving || copyProgress !== null
  // Only a preview of the exact list that would be saved lets the save go ahead.
  const previewed = checked.ok && !invalidPattern && preview !== null && JSON.stringify(preview.patterns) === JSON.stringify(checked.patterns) ? preview : null

  useEffect(() => {
    setDraftKeepCopy(keepCopy)
  }, [keepCopy])

  useEffect(() => {
    setDraftPatterns(savedPatternKey === '' ? [] : savedPatternKey.split('\0'))
    setPatternInput('')
    setPreview(null)
    // A preview still on its way was asked for the list before this one.
    previewSequence.current += 1
    setPreviewing(false)
  }, [savedPatternKey])

  const askPreview = async (next: readonly string[], quiet = false): Promise<void> => {
    const result = checkExcludePatterns(next)
    const sequence = ++previewSequence.current
    if (!result.ok || next.some((pattern) => pattern.includes('\0')) || client === null) {
      setPreview(null)
      setPreviewing(false)
      return
    }
    if (next.length === 0) {
      setPreview({ patterns: [], value: { matchCount: 0, matchBytes: 0 } })
      setPreviewing(false)
      return
    }
    if (!quiet) setPreviewing(true)
    const reply = await client.previewStoragePolicy({ excludePatterns: result.patterns })
    if (sequence !== previewSequence.current) return
    setPreviewing(false)
    if (reply.ok) {
      setPreview({ patterns: result.patterns, value: reply.value })
      setError(null)
    } else {
      setPreview(null)
      setConfirmingPattern(false)
      setError(reply.error.kind === 'cancelled' ? null : reply.error.kind === 'storage-failed' || reply.error.kind === 'internal' ? reply.error.why : 'Could not preview this never-copy pattern.')
    }
  }

  // A copy, a delete or a scan can change what the unsaved list matches. The old count stays up
  // until the new one arrives; the reader refuses a save made on it.
  useEffect(() => {
    if (changedPatterns) void askPreview(candidatePatterns, true)
  }, [revision])

  const savePatterns = async (list: PreviewedList): Promise<void> => {
    if (client === null || busy) return
    setSaving(true)
    setError(null)
    const reply = await client.setStoragePolicy({ keepCopy: draftKeepCopy, excludePatterns: list.patterns, purgeStoredCopy: false, previewed: list.value })
    setSaving(false)
    if (!reply.ok && reply.error.kind === 'preview-stale') {
      const { current } = reply.error
      previewSequence.current += 1
      setPreviewing(false)
      setPreview({ patterns: list.patterns, value: current })
      setRecounted(true)
      setConfirmingPattern(current.matchCount > 0)
      if (current.matchCount === 0) setError('The stored copies changed. Save again.')
      return
    }
    setConfirmingPattern(false)
    if (!reply.ok) {
      setError(saveError(reply.error))
      return
    }
    setPreview(null)
    onSaved()
  }

  const stopKeeping = async (purgeStoredCopy: boolean): Promise<void> => {
    if (client === null || busy) return
    setSaving(true)
    setError(null)
    const reply = await client.setStoragePolicy({ keepCopy: draftKeepCopy, excludePatterns, purgeStoredCopy })
    setSaving(false)
    if (!reply.ok) {
      setError(saveError(reply.error))
      return
    }
    setConfirmingDisable(false)
    setPreview(null)
    onSaved()
  }

  const changeKeepCopy = (checkedNow: boolean): void => {
    if (client === null) return
    setDraftKeepCopy(checkedNow)
    // With nothing stored there is nothing to keep or delete, so there is nothing to ask.
    if (!checkedNow && keepCopy && storedCopyBytes > 0) {
      setConfirmingDisable(true)
      return
    }
    void (async () => {
      setSaving(true)
      setError(null)
      const reply = await client.setStoragePolicy({ keepCopy: checkedNow, excludePatterns, purgeStoredCopy: false })
      setSaving(false)
      if (!reply.ok) {
        setDraftKeepCopy(keepCopy)
        setError(saveError(reply.error))
        return
      }
      onSaved()
    })()
  }

  const commitPatterns = (): void => {
    if (client === null || previewed === null || busy || previewing) return
    setRecounted(false)
    if (previewed.value.matchCount > 0) setConfirmingPattern(true)
    else void savePatterns(previewed)
  }

  const cancelDisable = (): void => {
    if (saving) return
    setConfirmingDisable(false)
    setDraftKeepCopy(keepCopy)
  }

  return (
    <section
      aria-labelledby="storage-panel-title"
      className="mt-5 max-w-[1200px] rounded-md border border-rx-border bg-rx-panel px-[18px] py-5"
      data-testid="storage-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id="storage-panel-title" className="font-sans text-body font-semibold text-rx-fg">Storage</h2>
          <div className="mt-3 max-w-[640px]">
            <Checkbox
              id="storage-keep-copy"
              checked={draftKeepCopy}
              disabled={busy || client === null}
              label="Keep a copy in app storage"
              description="Tools prune old logs. Check this to keep history here. Leave unchecked to save space if you manage your own log retention."
              onCheckedChange={changeKeepCopy}
            />
          </div>
        </div>
        <div className="min-w-[200px] text-right font-mono text-data tabular-nums text-rx-fg" data-testid="storage-estimate">
          <span>would use about {exactByteAmount(estimatedCopyBytes)}</span>
          {storedCopyBytes > 0 ? <span className="ml-2 text-rx-dim">{formatBytes(storedCopyBytes)} stored</span> : null}
          {copyProgress !== null ? <div className="mt-1 text-micro text-rx-dim">Copying {formatBytes(copyProgress.bytesDone)} of {formatBytes(copyProgress.bytesTotal)}</div> : null}
        </div>
      </div>

      <div className="mt-4 grid max-w-[720px] gap-2">
        <label htmlFor="storage-never-copy" className="font-mono text-data text-rx-fg">Never copy patterns</label>
        {draftPatterns.length > 0 ? (
          <ul className="grid gap-1" aria-label="Saved never-copy patterns">
            {draftPatterns.map((pattern) => (
              <li key={pattern} className="flex items-center justify-between gap-3 font-mono text-data text-rx-dim">
                <code className="truncate">{pattern}</code>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  ariaLabel={`Remove never-copy pattern ${pattern}`}
                  onClick={() => {
                    const next = draftPatterns.filter((item) => item !== pattern)
                    setDraftPatterns(next)
                    setPreview(null)
                    setError(null)
                    void askPreview(withInput(next, patternInput))
                  }}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <Input
          id="storage-never-copy"
          value={patternInput}
          placeholder="For example: private/**"
          ariaLabel="Never copy pattern"
          ariaDescribedBy="storage-pattern-help"
          invalid={validation !== null}
          onChange={(value) => {
            setPatternInput(value)
            setError(null)
            setPreview(null)
            void askPreview(withInput(draftPatterns, value))
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commitPatterns()
            }
          }}
        />
        <div id="storage-pattern-help" className="text-micro text-rx-dim">Add one pattern at a time. Originals stay in their source folders.</div>
        {validation !== null ? <p className="text-micro text-bad" role="alert">{validation}</p> : null}
        {previewing ? <p className="text-micro text-rx-dim" aria-live="polite">calculating…</p> : null}
        {previewed !== null && previewed.value.matchCount > 0 ? (
          <p className="text-micro text-rx-dim" data-testid="storage-preview" aria-live="polite">
            {previewed.value.matchCount.toLocaleString('en-US')} {previewed.value.matchCount === 1 ? 'file' : 'files'} · {exactByteAmount(previewed.value.matchBytes)} would be deleted
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Button disabled={busy || previewing || client === null || validation !== null || !changedPatterns || previewed === null} onClick={commitPatterns}>
            Save never-copy list
          </Button>
          {previewed !== null && previewed.value.matchCount > 0 && previewed.value.matchBytes === 0 ? <span className="text-micro text-rx-dim">Matching stored copies will be removed.</span> : null}
        </div>
        {error ?? copyError !== null ? <p className="text-micro text-bad" role="alert">{error ?? copyError}</p> : null}
      </div>

      <Modal
        open={confirmingPattern}
        title="Delete matching stored copies?"
        description="The matching copies in app storage will be deleted. The original logs stay in their folders."
        width="sm"
        onOpenChange={(open) => { if (!open) setConfirmingPattern(false) }}
        footer={
          <>
            <Button variant="ghost" onClick={() => { setConfirmingPattern(false) }}>Cancel</Button>
            <Button variant="danger" disabled={busy || preview === null} loading={saving} onClick={() => { if (preview !== null) void savePatterns(preview) }}>Delete copies and save</Button>
          </>
        }
      >
        <p className="px-[var(--rx-space-lg)] pb-[var(--rx-space-lg)] font-mono text-data text-rx-fg">
          {preview?.value.matchCount.toLocaleString('en-US') ?? 0} files · {exactByteAmount(preview?.value.matchBytes ?? 0)} would be deleted.
        </p>
        {recounted ? <p className="px-[var(--rx-space-lg)] pb-[var(--rx-space-lg)] text-micro text-rx-dim" role="status">The stored copies changed. This is the new count.</p> : null}
      </Modal>

      <Modal
        open={confirmingDisable}
        title="Stop keeping a copy?"
        description="You can keep the copies already stored, or delete them. The original logs stay in their folders."
        width="sm"
        onOpenChange={(open) => { if (!open) cancelDisable() }}
        footer={
          <>
            <Button variant="ghost" onClick={cancelDisable}>Keep copy enabled</Button>
            <Button variant="default" disabled={busy} loading={saving} onClick={() => void stopKeeping(false)}>Keep existing copies</Button>
            <Button variant="danger" disabled={busy} onClick={() => void stopKeeping(true)}>Delete stored copies</Button>
          </>
        }
      >
        <p className="px-[var(--rx-space-lg)] pb-[var(--rx-space-lg)] font-mono text-data text-rx-fg">{formatBytes(storedCopyBytes)} currently stored.</p>
      </Modal>
    </section>
  )
}
