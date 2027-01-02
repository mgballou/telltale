// @vitest-environment jsdom
// The Sources screen and SourcesTable over a scripted reader client. The real check is
// `node scripts/app-check.mjs sources` and `sources-edit` against the built Windows app; these
// cover the parts in jsdom. Every path and label here is fictional.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { instant } from 'agent-logs'
import type { Source } from 'agent-logs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { APP_NAME } from '../src/app-name'
import {
  formatBytes,
  formatLastScan,
  formatRange,
  splitPath,
  runnerName,
  statusOf,
} from '../src/components/SourcesTable'
import type { ReaderClient, ReaderEvent, Reply, ReplyMeta, RescanRequest, ScanId, ScanStatus, SourcesView } from '../src/reader/api'
import { sourceOfFolder } from '../src/reader/sources'
import { errorText, SOURCES_FOOTER, SourcesScreen as Screen } from '../src/routes/sources'
import type { SourcesScreenProps } from '../src/routes/sources'
import type { ShareHost } from '../src/share/share-host'
import { nativeShareHost } from '../src/share/share-host'

const SHARING_OFF: ShareHost = { ...nativeShareHost, state: () => Promise.resolve({ ok: true, value: { address: null, runs: [] } }) }

/** The screen with sharing off. `share.test.tsx` covers the Sharing panel. */
const SourcesScreen = (props: SourcesScreenProps) => <Screen shareHost={SHARING_OFF} {...props} />

const APP = resolve(import.meta.dirname, '..')

afterEach(() => {
  cleanup()
})

beforeAll(() => {
  Element.prototype.scrollIntoView = function scrollIntoView() {
    // No layout to scroll.
  }
})

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0)
const MIN = 60_000

function source(path: string, runner: Source['runner'], over: Partial<Source> = {}): Source {
  return {
    ...sourceOfFolder({ path, runner: runner === 'mixed' ? 'codex' : runner }),
    runner,
    fileCount: 1140,
    totalBytes: 2_400_000_000,
    minStartedAt: instant(Date.UTC(2026, 9, 23, 9)),
    maxEndedAt: instant(Date.UTC(2026, 10, 21, 9)),
    lastScannedAt: instant(NOW - 2 * MIN),
    ...over,
  }
}

const DANA_CLAUDE = source('C:\\Users\\dana\\.claude\\projects', 'claude_code', { label: 'dana-mbp' })
const DANA_CODEX = source('C:\\Users\\dana\\.codex\\sessions', 'codex', { label: 'dana-mbp', fileCount: 760, totalBytes: 1_600_000_000 })
const CI_VM = source('\\\\wsl.localhost\\ci-vm-02\\home\\ci\\.claude\\projects', 'claude_code', {
  label: 'ci-vm-02',
  fileCount: 702,
  totalBytes: 610_000_000,
  malformedLineCount: 7,
  status: 'warning',
  lastScannedAt: instant(NOW - 60 * MIN),
})

describe('restyled with tokens only', () => {
  it('hard-codes no color', () => {
    for (const file of ['src/components/SourcesTable.tsx', 'src/routes/sources.tsx']) {
      const code = readFileSync(resolve(APP, file), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n')
      expect(code, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/)
    }
  })
})

describe('the formats', () => {
  it('name each runner', () => {
    expect((['claude_code', 'codex', 'agy', 'mixed'] as const).map(runnerName)).toEqual(['Claude Code', 'Codex', 'Antigravity', 'mixed'])
  })

  it('give sizes in decimal units', () => {
    expect(formatBytes(2_400_000_000)).toBe('2.4 GB')
    expect(formatBytes(610_000_000)).toBe('610 MB')
    expect(formatBytes(1_600_000_000)).toBe('1.6 GB')
    expect(formatBytes(48_200)).toBe('48 KB')
    expect(formatBytes(0)).toBe('0 B')
  })

  it('give the range as dates, with the year only when it changes', () => {
    expect(formatRange(Date.UTC(2026, 9, 23, 12), Date.UTC(2026, 10, 21, 12))).toBe('Oct 23 – Nov 21')
    expect(formatRange(Date.UTC(2025, 11, 30, 12), Date.UTC(2026, 0, 2, 12))).toBe('Dec 30, 2025 – Jan 2')
    expect(formatRange(null, null)).toBe('–')
  })

  it('give the last scan as relative time', () => {
    expect(formatLastScan(null, NOW)).toBe('never')
    expect(formatLastScan(NOW - 20_000, NOW)).toBe('just now')
    expect(formatLastScan(NOW - 2 * MIN, NOW)).toBe('2 min ago')
    expect(formatLastScan(NOW - 61 * MIN, NOW)).toBe('1 h ago')
    expect(formatLastScan(NOW - 26 * 60 * MIN, NOW)).toBe('yesterday')
    expect(formatLastScan(NOW - 3 * 24 * 60 * MIN, NOW)).toBe('3 days ago')
  })

  it('split a path so its last folders always show', () => {
    expect(splitPath('\\\\wsl.localhost\\Ubuntu\\home\\someone\\.claude\\projects')).toEqual({
      head: '\\\\wsl.localhost\\Ubuntu\\home\\someone',
      tail: '\\.claude\\projects',
    })
    expect(splitPath('/home/someone/.gemini/antigravity-cli')).toEqual({ head: '/home/someone', tail: '/.gemini/antigravity-cli' })
    expect(splitPath('/home/someone/.gemini/antigravity-cli-long')).toEqual({ head: '/home/someone/.gemini', tail: '/antigravity-cli-long' })
    expect(splitPath('~/.codex/sessions')).toEqual({ head: '~', tail: '/.codex/sessions' })
    expect(splitPath('logs')).toEqual({ head: 'logs', tail: '' })
  })

  it('say scanning with progress, the malformed count, and why a root failed', () => {
    const scanning = { ...DANA_CLAUDE, status: 'scanning' as const }
    expect(statusOf(scanning, undefined, undefined).label).toBe('scanning…')
    const progress = { sourceId: DANA_CLAUDE.id, filesDone: 40, filesTotal: 100, bytesDone: 400, bytesTotal: 1000, runsIndexed: 12 }
    expect(statusOf(scanning, progress, undefined).label).toBe('scanning… 40%')
    expect(statusOf(scanning, { ...progress, bytesTotal: null }, undefined).label).toBe('scanning… 40/100')
    expect(statusOf(CI_VM, undefined, undefined)).toMatchObject({ label: '7 malformed lines', tone: 'warning' })
    expect(statusOf({ ...DANA_CODEX, status: 'warning', hasRecoveredHistory: true }, undefined, undefined).label).toBe('recovered history')
    const broken = { ...DANA_CODEX, status: 'error' as const }
    expect(statusOf(broken, undefined, 'not-found')).toMatchObject({ label: 'folder missing', tone: 'error' })
    expect(statusOf(broken, undefined, 'permission-denied')).toMatchObject({ label: 'unreadable', tone: 'error' })
    expect(statusOf(DANA_CLAUDE, undefined, undefined)).toMatchObject({ label: 'ok', tone: 'ok' })
    // Queued behind another scan: nothing has been read, so nothing is ok yet.
    expect(statusOf({ ...DANA_CLAUDE, lastScannedAt: null }, undefined, undefined)).toMatchObject({ label: 'not scanned yet', tone: 'neutral' })
  })
})

// ---------------------------------------------------------------------------------------------
// The screen over a scripted client.

const META: ReplyMeta = { indexVersion: 0, scanning: false, elapsed: 0 as ReplyMeta['elapsed'] }
const SCAN = 'scan-1' as ScanId

interface Scripted {
  readonly client: ReaderClient
  view: SourcesView
  status: ScanStatus | null
  readonly calls: { readonly name: string; readonly params: unknown }[]
  emit(event: ReaderEvent): void
}

function viewOf(sources: readonly Source[]): SourcesView {
  return {
    sourceLabelCount: new Set(sources.map((s) => s.label)).size,
    sources,
    storedCopyBytesBySource: Object.fromEntries(sources.map((s) => [s.id, 0])),
    storagePolicy: { keepCopy: false, excludePatterns: [], estimatedCopyBytes: 0, storedCopyBytes: 0 },
  }
}

function scriptedClient(sources: readonly Source[]): Scripted {
  const handlers = new Set<(event: ReaderEvent) => void>()
  const ok = <T,>(value: T): Promise<Reply<T>> => Promise.resolve({ ok: true, value, meta: META })
  const unbuilt = (): Promise<never> => Promise.reject(new Error('not used by the Sources screen'))
  const scripted: Scripted = {
    view: viewOf(sources),
    status: null,
    calls: [],
    emit(event) {
      for (const h of [...handlers]) h(event)
    },
    client: {
      getSourcesView: () => ok(scripted.view),
      getScanStatus: () => ok(scripted.status),
      subscribe(handler) {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      addSource: (params) => {
        scripted.calls.push({ name: 'addSource', params })
        const added = source(params.rootPath, 'mixed', { label: 'fixture', fileCount: 0, totalBytes: 0, lastScannedAt: null, status: 'scanning' })
        scripted.view = viewOf([...scripted.view.sources, added])
        return ok({ source: added, scan: { scanId: SCAN, sourceIds: [added.id] } })
      },
      relabelSource: (params) => {
        scripted.calls.push({ name: 'relabelSource', params })
        scripted.view = viewOf(scripted.view.sources.map((s) => (s.id === params.sourceId ? { ...s, label: params.label } : s)))
        const found = scripted.view.sources.find((s) => s.id === params.sourceId)
        if (found === undefined) throw new Error('no such source')
        return ok(found)
      },
      removeSource: (params) => {
        scripted.calls.push({ name: 'removeSource', params })
        scripted.view = viewOf(scripted.view.sources.filter((s) => s.id !== params.sourceId))
        return ok({ removedRunCount: 3, freedBytes: 0 })
      },
      rescanSources: (params: RescanRequest) => {
        scripted.calls.push({ name: 'rescanSources', params })
        return ok({ scanId: SCAN, sourceIds: params.sourceIds ?? scripted.view.sources.map((s) => s.id) })
      },
      getIndexView: unbuilt,
      search: unbuilt,
      getProjectView: unbuilt,
      getProjectTrends: unbuilt,
      getDeliveryView: unbuilt,
      getDeliveryList: unbuilt,
      getRecordView: unbuilt,
      getRecordSteps: unbuilt,
      getStepDetail: unbuilt,
      getShareSummary: unbuilt,
      getCompareView: unbuilt,
      cancelScan: unbuilt,
      previewStoragePolicy: (params) => {
        scripted.calls.push({ name: 'previewStoragePolicy', params })
        return ok({ matchCount: params.excludePatterns.length === 0 ? 0 : 2, matchBytes: params.excludePatterns.length === 0 ? 0 : 48_200 })
      },
      setStoragePolicy: (params) => {
        scripted.calls.push({ name: 'setStoragePolicy', params })
        scripted.view = {
          ...scripted.view,
          storagePolicy: { ...scripted.view.storagePolicy, keepCopy: params.keepCopy, excludePatterns: [...params.excludePatterns] },
        }
        return ok(scripted.view.storagePolicy)
      },
    },
  }
  return scripted
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await act(() => Promise.resolve())
}

const rowOf = (s: Source): HTMLElement => {
  const row = document.querySelector<HTMLElement>(`tr[data-row-id="${s.id}"]`)
  if (row === null) throw new Error(`no row for ${s.label}`)
  return row
}
const statusText = (s: Source): string => within(rowOf(s)).getByTestId('source-status').textContent

async function mount(sources: readonly Source[], pick: string | null = null): Promise<Scripted> {
  const s = scriptedClient(sources)
  render(
    <SourcesScreen
      client={s.client}
      clock={() => NOW}
      pickFolder={() => Promise.resolve(pick)}
    />,
  )
  await flush()
  return s
}

describe('the app\u2019s name on Sources', () => {
  it('is the current one in the intro and in the unreadable-folder message', async () => {
    await mount([])
    expect(screen.getByRole('heading', { level: 1 }).parentElement?.textContent).toContain(`${APP_NAME} reads session logs`)
    expect(errorText({ kind: 'source-unreadable', path: 'D:\\logs', reason: 'denied' } as never, [])).toBe(`${APP_NAME} cannot read D:\\logs (denied).`)
  })
})

describe('the Sources screen', () => {
  it('lists one row per folder, two rows sharing a label, with files and size right-aligned', async () => {
    await mount([DANA_CLAUDE, DANA_CODEX, CI_VM])
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Sources')
    const rows = document.querySelectorAll('tbody tr[data-row-id]')
    expect(rows).toHaveLength(3)

    const cells = (s: Source): string[] => [...rowOf(s).querySelectorAll('td')].map((td) => td.textContent)
    expect(cells(DANA_CLAUDE).slice(0, 8)).toEqual(['dana-mbp✎', 'Claude Code', 'C:\\Users\\dana\\.claude\\projects', '1,140', '2.4 GB', 'Oct 23 – Nov 21', '2 min ago', 'ok'])
    expect(cells(DANA_CODEX)[0]).toBe('dana-mbp✎')
    expect(cells(CI_VM)[6]).toBe('1 h ago')
    expect(statusText(CI_VM)).toBe('7 malformed lines')
    expect(within(rowOf(CI_VM)).getByTestId('source-status').querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('warning')

    const headers = [...document.querySelectorAll('thead th')].map((th) => [th.textContent, th.className.includes('text-right')])
    expect(headers.slice(0, 8)).toEqual([
      ['label', false],
      ['runner', false],
      ['path', false],
      ['files', true],
      ['size', true],
      ['range', false],
      ['last scan', false],
      ['status', false],
    ])
    const files = rowOf(DANA_CLAUDE).querySelectorAll('td')[3]
    expect(files?.className).toContain('text-right')
  })

  it('reads "Estimated dollars use list prices." at the foot and shows the storage panel', async () => {
    await mount([DANA_CLAUDE])
    expect(screen.getByTestId('sources-footer').textContent).toBe(SOURCES_FOOTER)
    expect(SOURCES_FOOTER).toBe('Estimated dollars use list prices.')
    expect(screen.getByRole('heading', { level: 2, name: 'Storage' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: /Keep a copy/ }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Tools prune old logs. Check this to keep history here. Leave unchecked to save space if you manage your own log retention.')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/plan[- ]window/i)
  })

  it('shows the byte-first estimate and each source’s stored bytes', async () => {
    const s = scriptedClient([DANA_CLAUDE, DANA_CODEX])
    s.view = {
      ...s.view,
      storedCopyBytesBySource: { [DANA_CLAUDE.id]: 18_000, [DANA_CODEX.id]: 30_200 },
      storagePolicy: { ...s.view.storagePolicy, estimatedCopyBytes: 2_400_000_000, storedCopyBytes: 48_200 },
    }
    render(<SourcesScreen client={s.client} clock={() => NOW} />)
    await flush()
    expect(screen.getByTestId('storage-estimate').textContent).toMatch(/^would use about 2,400,000,000 B \(2\.4 GB\)/)
    expect(screen.getByTestId(`source-stored-copy-${DANA_CLAUDE.id}`).textContent).toBe('18 KB')
    expect(screen.getByTestId(`source-stored-copy-${DANA_CODEX.id}`).textContent).toBe('30 KB')
  })

  it('shows a zero-byte estimate when there are no sources', async () => {
    await mount([])
    expect(screen.getByTestId('storage-estimate').textContent).toContain('would use about 0 B')
  })

  it('previews never-copy matches and their bytes before saving the pattern', async () => {
    const s = await mount([DANA_CLAUDE])
    const input = screen.getByRole('textbox', { name: 'Never copy pattern' })
    await userEvent.type(input, 'private/**')
    await flush()
    expect(s.calls).toContainEqual({ name: 'previewStoragePolicy', params: { excludePatterns: ['private/**'] } })
    expect(screen.getByTestId('storage-preview').textContent).toContain('2 files · 48,200 B (48 KB) would be deleted')
    expect(s.calls.some((call) => call.name === 'setStoragePolicy')).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Save never-copy list' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/48,200 B \(48 KB\) would be deleted/)).toBeTruthy()
    expect(s.calls.some((call) => call.name === 'setStoragePolicy')).toBe(false)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete copies and save' }))
    await flush()
    expect(s.calls).toContainEqual({
      name: 'setStoragePolicy',
      params: { keepCopy: false, excludePatterns: ['private/**'], purgeStoredCopy: false, previewed: { matchCount: 2, matchBytes: 48_200 } },
    })
  })

  it('shows inline validation for a blank pattern', async () => {
    await mount([DANA_CLAUDE])
    await userEvent.type(screen.getByRole('textbox', { name: 'Never copy pattern' }), '   ')
    expect(screen.getByRole('alert').textContent).toBe('A never-copy pattern cannot be blank.')
    expect(screen.getByRole('textbox', { name: 'Never copy pattern' }).getAttribute('aria-invalid')).toBe('true')
  })

  it('disables the copy policy checkbox while copies are being written', async () => {
    const s = await mount([DANA_CLAUDE])
    act(() => {
      s.emit({ kind: 'copy-progress', bytesDone: 20_000, bytesTotal: 48_000 })
    })
    expect(screen.getByRole('checkbox', { name: /Keep a copy/ }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByTestId('storage-estimate').textContent).toContain('Copying 20 KB of 48 KB')
  })

  it('keeps unsaved never-copy edits out of the stop-copying decision', async () => {
    const s = scriptedClient([DANA_CLAUDE])
    s.view = {
      ...s.view,
      storagePolicy: { keepCopy: true, excludePatterns: ['saved/**'], estimatedCopyBytes: 2_400_000_000, storedCopyBytes: 48_200 },
    }
    render(<SourcesScreen client={s.client} clock={() => NOW} />)
    await flush()
    await userEvent.type(screen.getByRole('textbox', { name: 'Never copy pattern' }), 'draft/**')
    await flush()
    await userEvent.click(screen.getByRole('checkbox', { name: /Keep a copy/ }))
    const dialog = screen.getByRole('dialog', { name: 'Stop keeping a copy?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep existing copies' }))
    await flush()
    expect(s.calls).toContainEqual({
      name: 'setStoragePolicy',
      params: { keepCopy: false, excludePatterns: ['saved/**'], purgeStoredCopy: false },
    })
  })

  it('shows the source error inline when a reader cannot answer', async () => {
    const gone = source('D:\\gone\\logs', 'codex', { label: 'old-export', fileCount: 0, totalBytes: 0, status: 'error' })
    const s = await mount([gone])
    act(() => {
      s.emit({ kind: 'scan-problem', scanId: SCAN, report: { sourceId: gone.id, path: gone.rootPath, problem: { kind: 'unreadable', reason: 'io' } } as never })
    })
    expect(within(rowOf(gone)).getByTestId('source-error-detail').textContent).toBe('(io)')
    expect(within(rowOf(gone)).getByTestId('source-error-detail').getAttribute('title')).toContain('could not be read (io)')
  })

  it('shows scanning… with live progress during "Rescan all", a loading button, then the status again', async () => {
    const s = await mount([DANA_CLAUDE, CI_VM])
    const rescanAll = screen.getByRole('button', { name: 'Rescan all' })
    await userEvent.click(rescanAll)
    await flush()
    expect(s.calls).toContainEqual({ name: 'rescanSources', params: { sourceIds: null, mode: 'incremental' } })
    expect(rescanAll.getAttribute('aria-busy')).toBe('true')

    s.view = viewOf([{ ...DANA_CLAUDE, status: 'scanning' }, { ...CI_VM, status: 'scanning' }])
    act(() => {
      s.emit({ kind: 'scan-started', scanId: SCAN, sourceIds: [DANA_CLAUDE.id, CI_VM.id], mode: 'incremental' })
    })
    await flush()
    expect(statusText(DANA_CLAUDE)).toBe('scanning…')
    act(() => {
      s.emit({ kind: 'scan-progress', scanId: SCAN, progress: { sourceId: DANA_CLAUDE.id, filesDone: 250, filesTotal: 1140, bytesDone: 600_000_000, bytesTotal: 2_400_000_000, runsIndexed: 80 } })
      s.emit({ kind: 'scan-progress', scanId: SCAN, progress: { sourceId: CI_VM.id, filesDone: 10, filesTotal: null, bytesDone: 0, bytesTotal: null, runsIndexed: 0 } })
    })
    expect(statusText(DANA_CLAUDE)).toBe('scanning… 25%')
    expect(statusText(CI_VM)).toBe('scanning…')
    act(() => {
      s.emit({ kind: 'scan-progress', scanId: SCAN, progress: { sourceId: CI_VM.id, filesDone: 20, filesTotal: 20, bytesDone: 0, bytesTotal: null, runsIndexed: 0 } })
    })
    expect(statusText(CI_VM)).toBe('waiting its turn…')
    expect(rescanAll.getAttribute('aria-busy')).toBe('true')

    s.view = viewOf([DANA_CLAUDE, CI_VM])
    act(() => {
      s.emit({ kind: 'scan-finished', scanId: SCAN, outcome: 'done', elapsed: 900 as never, indexVersion: 2 })
    })
    await flush()
    expect(statusText(DANA_CLAUDE)).toBe('ok')
    expect(statusText(CI_VM)).toBe('7 malformed lines')
    expect(rescanAll.getAttribute('aria-busy')).toBeNull()
  })

  it('picks up a scan already running when it mounts', async () => {
    const s = scriptedClient([{ ...DANA_CLAUDE, status: 'scanning' }])
    s.status = {
      scanId: SCAN,
      mode: 'incremental',
      startedAt: instant(NOW - 5000),
      progress: [{ sourceId: DANA_CLAUDE.id, filesDone: 5, filesTotal: 10, bytesDone: 0, bytesTotal: null, runsIndexed: 1 }],
    }
    render(<SourcesScreen client={s.client} clock={() => NOW} />)
    await flush()
    expect(statusText(DANA_CLAUDE)).toBe('scanning… 5/10')
    expect(screen.getByRole('button', { name: 'Rescan all' }).getAttribute('aria-busy')).toBe('true')
  })

  it('adds the folder the picker returns, with no label of its own', async () => {
    const s = await mount([DANA_CLAUDE], 'D:\\exports\\team')
    await userEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    await flush()
    expect(s.calls).toEqual([{ name: 'addSource', params: { rootPath: 'D:\\exports\\team', label: null } }])
    expect(document.querySelectorAll('tbody tr[data-row-id]')).toHaveLength(2)
    // Before its first scan the new folder's counts read as unknown, not as an empty folder.
    const added = [...document.querySelectorAll('tbody tr[data-row-id]')][1]
    expect([...(added?.querySelectorAll('td') ?? [])].slice(3, 5).map((td) => td.textContent)).toEqual(['–', '–'])
  })

  it('does nothing when the picker is cancelled', async () => {
    const s = await mount([DANA_CLAUDE], null)
    await userEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    await flush()
    expect(s.calls).toEqual([])
  })

  it('relabels in place: Enter commits, Esc cancels, an empty label stays open', async () => {
    const s = await mount([DANA_CLAUDE, DANA_CODEX])
    await userEvent.click(within(rowOf(DANA_CODEX)).getByRole('button', { name: `Edit label for ${DANA_CODEX.rootPath}` }))
    let field = within(rowOf(DANA_CODEX)).getByRole('textbox', { name: 'Label' })
    expect(document.activeElement).toBe(field)
    await userEvent.clear(field)
    await userEvent.type(field, 'gone{Escape}')
    await flush()
    expect(within(rowOf(DANA_CODEX)).queryByRole('textbox')).toBeNull()
    expect(s.calls).toEqual([])

    await userEvent.click(within(rowOf(DANA_CODEX)).getByRole('button', { name: `Edit label for ${DANA_CODEX.rootPath}` }))
    field = within(rowOf(DANA_CODEX)).getByRole('textbox', { name: 'Label' })
    await userEvent.clear(field)
    await userEvent.type(field, '   {Enter}')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(s.calls).toEqual([])

    await userEvent.clear(field)
    await userEvent.type(field, '  dana-laptop {Enter}')
    await flush()
    expect(s.calls).toEqual([{ name: 'relabelSource', params: { sourceId: DANA_CODEX.id, label: 'dana-laptop' } }])
    expect(within(rowOf(DANA_CODEX)).getByTestId('source-label').textContent).toBe('dana-laptop✎')
    expect(within(rowOf(DANA_CLAUDE)).getByTestId('source-label').textContent).toBe('dana-mbp✎')
  })

  it('presses the focused control on Enter while a row is selected', async () => {
    const s = await mount([DANA_CLAUDE, DANA_CODEX])
    const user = userEvent.setup()
    screen.getByRole('grid').focus()
    await user.keyboard('{ArrowDown}')
    expect(rowOf(DANA_CLAUDE).getAttribute('aria-selected')).toBe('true')
    within(rowOf(DANA_CODEX)).getByRole('button', { name: `Rescan ${DANA_CODEX.rootPath}` }).focus()
    await user.keyboard('{Enter}')
    await flush()
    expect(s.calls).toEqual([{ name: 'rescanSources', params: { sourceIds: [DANA_CODEX.id], mode: 'incremental' } }])
    within(rowOf(DANA_CODEX)).getByRole('button', { name: `Remove ${DANA_CODEX.rootPath}` }).focus()
    await user.keyboard('{Enter}')
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    within(rowOf(DANA_CODEX)).getByRole('button', { name: `Edit label for ${DANA_CODEX.rootPath}` }).focus()
    await user.keyboard('{Enter}')
    expect(within(rowOf(DANA_CODEX)).getByRole('textbox', { name: 'Label' })).toBe(document.activeElement)
  })

  it('rescans one row, and removes one only through the confirm dialog', async () => {
    const s = await mount([DANA_CLAUDE, DANA_CODEX])
    await userEvent.click(within(rowOf(DANA_CODEX)).getByRole('button', { name: `Rescan ${DANA_CODEX.rootPath}` }))
    await flush()
    expect(s.calls).toEqual([{ name: 'rescanSources', params: { sourceIds: [DANA_CODEX.id], mode: 'incremental' } }])

    await userEvent.click(within(rowOf(DANA_CODEX)).getByRole('button', { name: `Remove ${DANA_CODEX.rootPath}` }))
    let dialog = screen.getByRole('dialog')
    expect(within(dialog).getByTestId('remove-source-dialog').textContent).toContain(DANA_CODEX.rootPath)
    expect(within(dialog).getByTestId('remove-source-dialog').textContent).toContain('Telltale forgets the ')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(s.calls).toHaveLength(1)

    await userEvent.click(within(rowOf(DANA_CODEX)).getByRole('button', { name: `Remove ${DANA_CODEX.rootPath}` }))
    dialog = screen.getByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await flush()
    expect(s.calls[1]).toEqual({ name: 'removeSource', params: { sourceId: DANA_CODEX.id, deleteStoredCopy: false } })
    expect(document.querySelectorAll('tbody tr[data-row-id]')).toHaveLength(1)
  })

  it('shows "folder missing" in red when the scan cannot find a root', async () => {
    const gone = source('D:\\gone\\logs', 'codex', { label: 'old-export', fileCount: 0, totalBytes: 0 })
    const s = await mount([DANA_CLAUDE, gone])
    act(() => {
      s.emit({ kind: 'scan-started', scanId: SCAN, sourceIds: [gone.id], mode: 'incremental' })
      s.emit({ kind: 'scan-problem', scanId: SCAN, report: { sourceId: gone.id, path: gone.rootPath, problem: { kind: 'unreadable', reason: 'not-found' } } as never })
    })
    s.view = viewOf([DANA_CLAUDE, { ...gone, status: 'error' }])
    act(() => {
      s.emit({ kind: 'scan-finished', scanId: SCAN, outcome: 'done', elapsed: 10 as never, indexVersion: 1 })
    })
    await flush()
    expect(statusText(gone)).toBe('folder missing')
    expect(within(rowOf(gone)).getByTestId('source-status').querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('error')
  })

  it('says why an add failed, under the table', async () => {
    const s = scriptedClient([DANA_CLAUDE])
    const client: ReaderClient = { ...s.client, addSource: () => Promise.resolve({ ok: false, error: { kind: 'source-exists', sourceId: DANA_CLAUDE.id } }) }
    render(<SourcesScreen client={client} clock={() => NOW} pickFolder={() => Promise.resolve(DANA_CLAUDE.rootPath)} />)
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    await flush()
    expect(screen.getByRole('alert').textContent).toBe('That folder is already a source (dana-mbp).')
  })
})

// ---------------------------------------------------------------------------------------------
// The storage panel never writes a list the user has not seen previewed, and never before the
// saved policy has loaded.

type Policy = SourcesView['storagePolicy']

const NEVER = 'Never copy pattern'
const SAVE_LIST = 'Save never-copy list'

/** A client whose preview matches stored copies only when the list holds `matching`, or fails. */
async function mountPanel(
  policy: Partial<Policy>,
  options: { readonly matching?: string; readonly failPreview?: () => boolean } = {},
): Promise<Scripted> {
  const s = scriptedClient([DANA_CLAUDE])
  s.view = { ...s.view, storagePolicy: { ...s.view.storagePolicy, ...policy } }
  const base = s.client
  const client: ReaderClient = {
    ...base,
    previewStoragePolicy: (params) => {
      s.calls.push({ name: 'previewStoragePolicy', params })
      if (options.failPreview?.() === true) return Promise.resolve({ ok: false, error: { kind: 'internal', why: 'the preview could not run' } })
      const hit = options.matching !== undefined && params.excludePatterns.includes(options.matching)
      return Promise.resolve({ ok: true, value: { matchCount: hit ? 2 : 0, matchBytes: hit ? 48_200 : 0 }, meta: META })
    },
  }
  render(<SourcesScreen client={client} clock={() => NOW} />)
  await flush()
  return s
}

const writes = (s: Scripted): unknown[] => s.calls.filter((call) => call.name === 'setStoragePolicy').map((call) => call.params)

describe('the storage panel saves only the list it previewed', () => {
  it('previews the typed pattern again after a saved chip is removed, and asks before deleting', async () => {
    const s = await mountPanel({ excludePatterns: ['other/**'], storedCopyBytes: 48_200 }, { matching: 'draft/**' })
    await userEvent.type(screen.getByRole('textbox', { name: NEVER }), 'draft/**')
    await flush()
    await userEvent.click(screen.getByRole('button', { name: 'Remove never-copy pattern other/**' }))
    await flush()
    expect(s.calls).toContainEqual({ name: 'previewStoragePolicy', params: { excludePatterns: ['draft/**'] } })
    expect(screen.getByTestId('storage-preview').textContent).toContain('2 files')

    await userEvent.click(screen.getByRole('button', { name: SAVE_LIST }))
    const dialog = screen.getByRole('dialog', { name: 'Delete matching stored copies?' })
    expect(writes(s)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete copies and save' }))
    await flush()
    expect(writes(s)).toEqual([{ keepCopy: false, excludePatterns: ['draft/**'], purgeStoredCopy: false, previewed: { matchCount: 2, matchBytes: 48_200 } }])
  })

  it('writes nothing after a failed preview, by the button or by Enter', async () => {
    let fail = false
    const s = await mountPanel({ excludePatterns: ['other/**'], storedCopyBytes: 48_200 }, { matching: 'draft/**', failPreview: () => fail })
    fail = true
    const input = screen.getByRole('textbox', { name: NEVER })
    await userEvent.type(input, 'draft/**')
    await flush()
    expect(screen.getByRole('alert').textContent).toContain('the preview could not run')
    expect(screen.getByRole('button', { name: SAVE_LIST }).hasAttribute('disabled')).toBe(true)
    await userEvent.type(input, '{Enter}')
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(writes(s)).toEqual([])

    // A removed chip after the failure leaves the new list unpreviewed too.
    await userEvent.click(screen.getByRole('button', { name: 'Remove never-copy pattern other/**' }))
    await flush()
    expect(screen.getByRole('button', { name: SAVE_LIST }).hasAttribute('disabled')).toBe(true)
    await userEvent.type(input, '{Enter}')
    await flush()
    expect(writes(s)).toEqual([])
  })

  it('saves a list whose preview matched nothing without a dialog', async () => {
    const s = await mountPanel({ excludePatterns: [] }, { matching: 'draft/**' })
    await userEvent.type(screen.getByRole('textbox', { name: NEVER }), 'quiet/**')
    await flush()
    await userEvent.click(screen.getByRole('button', { name: SAVE_LIST }))
    await flush()
    expect(writes(s)).toEqual([{ keepCopy: false, excludePatterns: ['quiet/**'], purgeStoredCopy: false, previewed: { matchCount: 0, matchBytes: 0 } }])
  })
})

describe('the storage panel and the saved policy', () => {
  it('writes nothing before the policy arrives, then keeps the saved exclusions', async () => {
    const s = scriptedClient([DANA_CLAUDE])
    s.view = { ...s.view, storagePolicy: { ...s.view.storagePolicy, excludePatterns: ['saved/**'] } }
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const client: ReaderClient = { ...s.client, getSourcesView: async (params) => { await gate; return s.client.getSourcesView(params) } }
    render(<SourcesScreen client={client} clock={() => NOW} />)
    await flush()
    const box = screen.getByRole('checkbox', { name: /Keep a copy/ })
    await userEvent.click(box)
    await flush()
    expect(writes(s)).toEqual([])

    release?.()
    await flush()
    await userEvent.click(screen.getByRole('checkbox', { name: /Keep a copy/ }))
    await flush()
    expect(writes(s)).toEqual([{ keepCopy: true, excludePatterns: ['saved/**'], purgeStoredCopy: false }])
  })

  it('stops keeping copies at once when none are stored', async () => {
    const s = await mountPanel({ keepCopy: true, excludePatterns: ['saved/**'], storedCopyBytes: 0 })
    await userEvent.click(screen.getByRole('checkbox', { name: /Keep a copy/ }))
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(writes(s)).toEqual([{ keepCopy: false, excludePatterns: ['saved/**'], purgeStoredCopy: false }])
  })

  it('puts the box back and writes nothing when Escape closes the stop dialog', async () => {
    const s = await mountPanel({ keepCopy: true, excludePatterns: ['saved/**'], storedCopyBytes: 48_200 })
    await userEvent.click(screen.getByRole('checkbox', { name: /Keep a copy/ }))
    expect(screen.getByRole('dialog', { name: 'Stop keeping a copy?' })).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('checkbox', { name: /Keep a copy/ }).getAttribute('aria-checked')).toBe('true')
    expect(writes(s)).toEqual([])
  })
})

describe('the storage panel when a background copy fails', () => {
  it('clears progress, frees the controls and shows why', async () => {
    const s = await mountPanel({ keepCopy: true })
    act(() => {
      s.emit({ kind: 'copy-progress', bytesDone: 20_000, bytesTotal: 48_000 })
    })
    const box = screen.getByRole('checkbox', { name: /Keep a copy/ })
    expect(box.hasAttribute('disabled')).toBe(true)
    act(() => {
      s.emit({ kind: 'copy-failed', why: 'the storage disk is full' })
    })
    await flush()
    expect(screen.getByTestId('storage-estimate').textContent).not.toContain('Copying')
    expect(screen.getByRole('checkbox', { name: /Keep a copy/ }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('alert').textContent).toContain('the storage disk is full')
  })
})

describe('the storage panel when a preview goes stale', () => {
  const COPYING = { keepCopy: true, excludePatterns: [], storedCopyBytes: 0 }

  /** A reader that counts `stored` matches now, and refuses a save confirmed on another count. */
  async function mountStale(refreshes: boolean) {
    const s = scriptedClient([DANA_CLAUDE])
    s.view = { ...s.view, storagePolicy: { ...s.view.storagePolicy, ...COPYING } }
    const reader = { stored: 0, copying: false }
    const count = () => ({ matchCount: reader.stored, matchBytes: reader.stored * 1000 })
    const saved = s.client.setStoragePolicy
    const client: ReaderClient = {
      ...s.client,
      previewStoragePolicy: () => Promise.resolve({ ok: true, value: count(), meta: META }),
      setStoragePolicy: (params) => {
        if (reader.copying) return Promise.resolve({ ok: false, error: { kind: 'copy-running' } })
        if (params.previewed?.matchCount !== reader.stored) return Promise.resolve({ ok: false, error: { kind: 'preview-stale', current: count() } })
        return saved(params)
      },
    }
    render(<SourcesScreen client={client} clock={() => NOW} />)
    await flush()
    act(() => { s.emit({ kind: 'copy-progress', bytesDone: 0, bytesTotal: 2000 }) })
    await userEvent.type(screen.getByRole('textbox', { name: NEVER }), 'draft/**')
    await flush()
    if (refreshes) reader.stored = 2
    act(() => { s.emit({ kind: 'sources-changed' }) })
    await flush()
    return { s, reader }
  }

  it('asks before deleting when a copy lands after the pattern was previewed', async () => {
    const { s } = await mountStale(true)
    expect(screen.getByTestId('storage-preview').textContent).toContain('2 files')
    await userEvent.click(screen.getByRole('button', { name: SAVE_LIST }))
    await flush()
    expect(writes(s)).toEqual([])
    expect(screen.getByRole('dialog', { name: 'Delete matching stored copies?' }).textContent).toContain('2 files')
  })

  it('opens the dialog with the reader’s new count when it refuses a save, then saves on that count', async () => {
    const { s, reader } = await mountStale(false)
    reader.stored = 3 // The panel has heard nothing of these.
    await userEvent.click(screen.getByRole('button', { name: SAVE_LIST }))
    await flush()
    expect(writes(s)).toEqual([])
    const dialog = screen.getByRole('dialog', { name: 'Delete matching stored copies?' })
    expect(dialog.textContent).toContain('3 files')

    reader.stored = 4 // And one more while the dialog is open.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete copies and save' }))
    await flush()
    expect(writes(s)).toEqual([])
    expect(screen.getByRole('dialog').textContent).toContain('4 files')
    expect(screen.getByRole('dialog').textContent).toContain('The stored copies changed. This is the new count.')

    await userEvent.click(screen.getByRole('button', { name: 'Delete copies and save' }))
    await flush()
    expect(writes(s)).toEqual([
      { keepCopy: true, excludePatterns: ['draft/**'], purgeStoredCopy: false, previewed: { matchCount: 4, matchBytes: 4000 } },
    ])
  })

  it('says to wait when the reader refuses a save because a copy is running', async () => {
    const { s, reader } = await mountStale(false)
    reader.copying = true
    await userEvent.click(screen.getByRole('button', { name: SAVE_LIST }))
    await flush()
    expect(writes(s)).toEqual([])
    expect(screen.getByRole('alert').textContent).toBe('App storage is being updated. Save again when it finishes.')
  })

  it('drops a preview that answers after its list was saved', async () => {
    const s = scriptedClient([DANA_CLAUDE])
    const value = { matchCount: 2, matchBytes: 2000 }
    const late: (() => void)[] = []
    let hold = false
    const saved = s.client.setStoragePolicy
    const client: ReaderClient = {
      ...s.client,
      previewStoragePolicy: async () => {
        if (hold) await new Promise<void>((resolve) => { late.push(resolve) })
        return { ok: true, value, meta: META }
      },
      setStoragePolicy: async (params) => {
        const reply = await saved(params)
        s.emit({ kind: 'sources-changed' }) // The reader sends this before its reply.
        return reply
      },
    }
    render(<SourcesScreen client={client} clock={() => NOW} />)
    await flush()
    await userEvent.type(screen.getByRole('textbox', { name: NEVER }), 'draft/**')
    await flush()
    await userEvent.click(screen.getByRole('button', { name: SAVE_LIST }))
    hold = true
    await userEvent.click(screen.getByRole('button', { name: 'Delete copies and save' }))
    await flush()
    expect(late.length).toBeGreaterThan(0)
    await act(async () => { for (const answer of late) answer(); await Promise.resolve() })
    await flush()
    expect(screen.queryByTestId('storage-preview')).toBeNull()
  })
})

it('calls the app by its name under the heading', async () => {
  await mount([])
  expect(screen.getByText(/reads session logs where they live/).textContent).toContain(`${APP_NAME} reads session logs`)
})
