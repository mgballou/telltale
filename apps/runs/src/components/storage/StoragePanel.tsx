import { checkExcludePatterns } from 'agent-logs'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/primitives/button'
import { Checkbox } from '@/components/primitives/checkbox'
import { Input } from '@/components/primitives/input'
import { Modal } from '@/components/primitives/modal'

import type { ReaderClient, StoragePolicyPreview } from '../../reader/api'
import { formatBytes } from '../SourcesTable'

export interface StoragePanelProps {
  readonly client: ReaderClient | null
  readonly keepCopy: boolean
  readonly excludePatterns: readonly string[]
  readonly estimatedCopyBytes: number
  readonly storedCopyBytes: number
  readonly copyProgress: { readonly bytesDone: number; readonly bytesTotal: number } | null
  readonly onSaved: () => void
}

const exactByteAmount = (bytes: number): string => `${bytes.toLocaleString('en-US')} B (${formatBytes(bytes)})`

export function StoragePanel({
  client,
  keepCopy,
  excludePatterns,
  estimatedCopyBytes,
  storedCopyBytes,
  copyProgress,
  onSaved,
}: StoragePanelProps) {
  const [draftKeepCopy, setDraftKeepCopy] = useState(keepCopy)
  const [draftPatterns, setDraftPatterns] = useState<readonly string[]>(excludePatterns)
  const [patternInput, setPatternInput] = useState('')
  const [preview, setPreview] = useState<StoragePolicyPreview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingPattern, setConfirmingPattern] = useState(false)
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const previewSequence = useRef(0)
  const savedPatternKey = excludePatterns.join('\0')
  const pendingBlank = patternInput.length > 0 && patternInput.trim() === ''
  const candidatePatterns = patternInput.trim() === '' ? draftPatterns : [...draftPatterns, patternInput.trim()]
  const checked = checkExcludePatterns(candidatePatterns)
  const invalidPattern = candidatePatterns.some((pattern) => pattern.includes('\0'))
  const validation = pendingBlank || !checked.ok ? 'A never-copy pattern cannot be blank.' : invalidPattern ? 'A never-copy pattern cannot contain a null character.' : null
  const changedPatterns = checked.ok && JSON.stringify(checked.patterns) !== JSON.stringify(excludePatterns)
  const busy = saving || copyProgress !== null

  useEffect(() => {
    setDraftKeepCopy(keepCopy)
  }, [keepCopy])

  useEffect(() => {
    setDraftPatterns(savedPatternKey === '' ? [] : savedPatternKey.split('\0'))
    setPatternInput('')
    setPreview(null)
  }, [savedPatternKey])

  const askPreview = async (next: readonly string[]): Promise<void> => {
    const result = checkExcludePatterns(next)
    const sequence = ++previewSequence.current
    if (!result.ok || next.some((pattern) => pattern.includes('\0')) || client === null) {
      setPreview(null)
      setPreviewing(false)
      return
    }
    if (next.length === 0) {
      setPreview({ matchCount: 0, matchBytes: 0 })
      setPreviewing(false)
      return
    }
    setPreviewing(true)
    const reply = await client.previewStoragePolicy({ excludePatterns: result.patterns })
    if (sequence !== previewSequence.current) return
    setPreviewing(false)
    if (reply.ok) {
      setPreview(reply.value)
      setError(null)
    } else {
      setPreview(null)
      setError(reply.error.kind === 'cancelled' ? null : reply.error.kind === 'storage-failed' || reply.error.kind === 'internal' ? reply.error.why : 'Could not preview this never-copy pattern.')
    }
  }

  const save = async (purgeStoredCopy = false, nextPatterns?: readonly string[]): Promise<void> => {
    const patternsToSave = nextPatterns ?? (checked.ok ? checked.patterns : null)
    if (client === null || patternsToSave === null || (nextPatterns === undefined && invalidPattern) || busy) return
    setSaving(true)
    setError(null)
    const reply = await client.setStoragePolicy({ keepCopy: draftKeepCopy, excludePatterns: patternsToSave, purgeStoredCopy })
    setSaving(false)
    if (!reply.ok) {
      setError(reply.error.kind === 'storage-failed' || reply.error.kind === 'internal' ? reply.error.why : 'Could not save the storage policy.')
      return
    }
    setConfirmingPattern(false)
    setConfirmingDisable(false)
    setPreview(null)
    onSaved()
  }

  const changeKeepCopy = (checkedNow: boolean): void => {
    setDraftKeepCopy(checkedNow)
    if (!checkedNow && keepCopy) {
      setConfirmingDisable(true)
      return
    }
    void (async () => {
      if (client === null) return
      setSaving(true)
      setError(null)
      const reply = await client.setStoragePolicy({ keepCopy: checkedNow, excludePatterns, purgeStoredCopy: false })
      setSaving(false)
      if (!reply.ok) {
        setDraftKeepCopy(keepCopy)
        setError(reply.error.kind === 'storage-failed' || reply.error.kind === 'internal' ? reply.error.why : 'Could not save the storage policy.')
        return
      }
      onSaved()
    })()
  }

  const commitPatterns = (): void => {
    if (client === null || !checked.ok || invalidPattern || busy || previewing) return
    if ((preview?.matchCount ?? 0) > 0) setConfirmingPattern(true)
    else void save(false)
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
                    void askPreview(next)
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
            void askPreview(value.trim() === '' ? draftPatterns : [...draftPatterns, value.trim()])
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
        {preview !== null && preview.matchCount > 0 ? (
          <p className="text-micro text-rx-dim" data-testid="storage-preview" aria-live="polite">
            {preview.matchCount.toLocaleString('en-US')} {preview.matchCount === 1 ? 'file' : 'files'} · {exactByteAmount(preview.matchBytes)} would be deleted
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Button disabled={busy || previewing || client === null || validation !== null || !changedPatterns} onClick={commitPatterns}>
            Save never-copy list
          </Button>
          {preview !== null && preview.matchCount > 0 && preview.matchBytes === 0 ? <span className="text-micro text-rx-dim">Matching stored copies will be removed.</span> : null}
        </div>
        {error !== null ? <p className="text-micro text-bad" role="alert">{error}</p> : null}
      </div>

      <Modal
        open={confirmingPattern}
        title="Delete matching stored copies?"
        description="The matching copies in app storage will be deleted. The original logs stay in their folders."
        width="sm"
        onOpenChange={setConfirmingPattern}
        footer={
          <>
            <Button variant="ghost" onClick={() => { setConfirmingPattern(false) }}>Cancel</Button>
            <Button variant="danger" disabled={busy} loading={saving} onClick={() => void save(false)}>Delete copies and save</Button>
          </>
        }
      >
        <p className="px-[var(--rx-space-lg)] pb-[var(--rx-space-lg)] font-mono text-data text-rx-fg">
          {preview?.matchCount.toLocaleString('en-US') ?? 0} files · {exactByteAmount(preview?.matchBytes ?? 0)} would be deleted.
        </p>
      </Modal>

      <Modal
        open={confirmingDisable}
        title="Stop keeping a copy?"
        description="You can keep the copies already stored, or delete them. The original logs stay in their folders."
        width="sm"
        onOpenChange={setConfirmingDisable}
        footer={
          <>
            <Button variant="ghost" onClick={() => { setConfirmingDisable(false); setDraftKeepCopy(true) }}>Keep copy enabled</Button>
            <Button variant="default" disabled={busy} loading={saving} onClick={() => void save(false, excludePatterns)}>Keep existing copies</Button>
            <Button variant="danger" disabled={busy} onClick={() => void save(true, excludePatterns)}>Delete stored copies</Button>
          </>
        }
      >
        <p className="px-[var(--rx-space-lg)] pb-[var(--rx-space-lg)] font-mono text-data text-rx-fg">{formatBytes(storedCopyBytes)} currently stored.</p>
      </Modal>
    </section>
  )
}
