// @vitest-environment jsdom
// The search palette: what it lists, the debounced and aborted `search` calls behind it, its keys,
// the match rings on the galaxy and the strip, and the whole path in the app from Ctrl+K to a
// run's Record page or a filter chip. Every name, path and figure here is made up. The real
// check is `node scripts/app-check.mjs palette` against the built Windows app.

import { absPath, instant, runId } from 'agent-logs'
import { act, cleanup, render, renderHook, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { GalaxyScene, readPalette } from '../src/galaxy/galaxy-scene'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import type { IndexRow, IndexView, IndexViewRequest, ReaderClient, ReaderEvent, Reply, ReplyMeta, SearchRequest, SearchResult, SourcesView } from '../src/reader/api'
import type { StartedReader } from '../src/reader/start-reader'
import { chipOfFile, chipOfSuggestion, chipOfTool, shortPath, withChip, withoutChip } from '../src/search/filter-chips'
import { itemsOf, recentRuns, sectionsOf } from '../src/search/palette-items'
import { SearchPalette, emptyText, OPEN_HINT, SEARCHING_TEXT } from '../src/search/search-palette'
import { PALETTE_LIMIT, SEARCH_DEBOUNCE_MS, useSearch, type SearchState } from '../src/search/use-search'
import type { SearchScope } from '../src/search/use-search'
import { StripScene, readStripPalette } from '../src/strip/strip-scene'
import type { TimeStripState } from '../src/strip/strip-scene'
import { galaxy, project, row, runsOf, viewOf } from './galaxy-fixtures'

const META: ReplyMeta = { indexVersion: 1, scanning: false, elapsed: 2 as ReplyMeta['elapsed'] }
const FILE = absPath('/home/dev/projects/web-app/src/webhooks/sender.ts')

function resultOf(rows: readonly IndexRow[], more: Partial<SearchResult> = {}): SearchResult {
  return { query: 'q', runs: rows.slice(0, PALETTE_LIMIT), matchedRunIds: rows.map((r) => r.runId), matchedByDay: [], files: [], tools: [], filterSuggestions: [], ...more }
}

/** Three runs, two files' worth of hits, one tool and one filter suggestion. */
function fullResult(): SearchResult {
  return resultOf([row(1, { title: 'Add retry to webhook sender' }), row(2, { title: 'Log webhook retry attempts' }), row(3, { title: 'Cap webhook retries' })], {
    files: [
      { path: FILE, runCount: 3 },
      { path: absPath('/home/dev/projects/web-app/src/webhooks/sender.test.ts'), runCount: 1 },
    ],
    tools: [{ rawToolName: 'Bash', category: 'Command', runCount: 2 }],
    filterSuggestions: [{ id: 'project:/home/dev/projects/billing-api', label: 'project: billing-api', kind: 'project', value: '/home/dev/projects/billing-api' }],
  })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  window.location.hash = ''
})

/* ------------------------------------------------------------ the parts -- */

describe('filter chips', () => {
  it('keep one chip per filter, label each kind, and shorten long paths', () => {
    const file = chipOfFile({ path: FILE, runCount: 3 })
    expect(file).toEqual({ id: `file:${FILE}`, label: 'file: …/src/webhooks/sender.ts', filter: { kind: 'file', value: FILE } })
    expect(chipOfTool({ rawToolName: 'Bash', category: 'Command', runCount: 2 })).toEqual({ id: 'tool:Bash', label: 'tool: Bash', filter: { kind: 'tool', value: 'Bash' } })
    expect(chipOfSuggestion({ id: 'model:claude-opus', label: 'model: claude-opus', kind: 'model', value: 'claude-opus' }).id).toBe('model:claude-opus')
    const one = withChip([], file)
    expect(withChip(one, chipOfFile({ path: FILE, runCount: 9 }))).toBe(one)
    expect(withoutChip(one, file.id)).toEqual([])
    expect(shortPath('src/a.ts')).toBe('src/a.ts')
    expect(shortPath('C:\\Users\\dev\\repo\\src\\a.ts')).toBe('…/repo/src/a.ts')
  })
})

describe('palette items', () => {
  it('list RUNS (headed by every match), FILES, TOOLS and FILTER in that order, empty ones left out', () => {
    const r = fullResult()
    const sections = sectionsOf({ ...r, matchedRunIds: [...r.matchedRunIds, runId('run-40'), runId('run-41')] }, [])
    expect(sections.map((s) => [s.title, s.count, s.items.length])).toEqual([
      ['RUNS', 5, 3],
      ['FILES', 2, 2],
      ['TOOLS', 1, 1],
      ['FILTER', null, 1],
    ])
    expect(itemsOf(sections).map((i) => i.kind)).toEqual(['run', 'run', 'run', 'file', 'file', 'tool', 'filter'])
    expect(sectionsOf(resultOf([]), [])).toEqual([])
  })

  it('list the newest shown runs of the held view when there is no query', () => {
    const runs = [...runsOf(3, 10), { row: row(1), visible: false }, { row: row(2), visible: true }]
    const view = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 5), runs), galaxy(project('/p/b', 'beta', 300, 0, 2), runsOf(2, 5))])
    const recent = recentRuns(view, 3)
    // run-1 is hidden by a filter; run-2 is newest (fixtures start an hour apart, newest first).
    expect(recent.map((r) => r.runId)).toEqual(['run-2', 'run-5', 'run-6'])
    expect(sectionsOf(null, recent).map((s) => [s.title, s.items.length])).toEqual([['RECENT RUNS', 3]])
    expect(recentRuns(null)).toEqual([])
  })
})

/* ------------------------------------------------------- the search call -- */

interface Pending {
  readonly request: SearchRequest
  readonly signal: AbortSignal | undefined
  resolve(result: SearchResult): void
}

/** A client whose `search` waits for the test, and settles `cancelled` on abort as the real one does. */
function searchClient() {
  const pending: Pending[] = []
  const handlers = new Set<(event: ReaderEvent) => void>()
  const client = {
    search: (request: SearchRequest, options?: { readonly signal?: AbortSignal }) =>
      new Promise<Reply<SearchResult>>((resolve) => {
        const signal = options?.signal
        signal?.addEventListener('abort', () => {
          resolve({ ok: false, error: { kind: 'cancelled' } })
        })
        pending.push({ request, signal, resolve: (value) => { resolve({ ok: true, value, meta: META }); } })
      }),
    subscribe: (handler: (event: ReaderEvent) => void) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  } as unknown as ReaderClient
  return { client, pending, emit: (e: ReaderEvent) => { handlers.forEach((h) => { h(e); }); } }
}

const SCOPE: SearchScope = { range: '30d', filters: [], hiddenSourceLabels: [] }

describe('useSearch', () => {
  beforeEach(() => {
    // Timers only: the marks need the real `performance`.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  it('waits 80 ms after the last key, aborts the call a newer key replaces, and asks nothing for an empty query or a closed palette', async () => {
    const s = searchClient()
    const { result, rerender } = renderHook(({ open, query }: { open: boolean; query: string }) => useSearch(s.client, open, query, SCOPE, 'UTC'), {
      initialProps: { open: true, query: '' },
    })
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(s.pending).toHaveLength(0)

    // Two keys inside 80 ms: one call, for the second.
    rerender({ open: true, query: 'w' })
    await act(() => vi.advanceTimersByTimeAsync(40))
    rerender({ open: true, query: 'we' })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS - 1))
    expect(s.pending).toHaveLength(0)
    expect(result.current.loading).toBe(true)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(s.pending.map((p) => p.request.query)).toEqual(['we'])
    expect(s.pending[0]?.request).toMatchObject({ range: '30d', limit: PALETTE_LIMIT, timeZone: 'UTC', filters: [], hiddenSourceLabels: [] })

    // A key while that call is out aborts it.
    rerender({ open: true, query: 'web' })
    expect(s.pending[0]?.signal?.aborted).toBe(true)
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    expect(s.pending.map((p) => p.request.query)).toEqual(['we', 'web'])
    const r = fullResult()
    await act(async () => {
      s.pending[1]?.resolve(r)
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current).toMatchObject({ result: r, seq: 2, loading: false, error: null })

    // The query trimmed to nothing drops the matches, at once.
    rerender({ open: true, query: '  ' })
    expect(result.current.result).toBeNull()
    rerender({ open: false, query: 'web' })
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(s.pending).toHaveLength(2)
    expect(result.current.result).toBeNull()
  })

  it('clears the last error when a new call starts, and ignores a reply to a call it aborted', async () => {
    // A client that fails its first call, and answers later calls only when told, abort or not.
    const later: { query: string; resolve: (r: SearchResult) => void }[] = []
    let first = true
    const client = {
      search: (request: SearchRequest) => {
        if (first) {
          first = false
          return Promise.resolve({ ok: false, error: { kind: 'internal', why: 'disk full' } })
        }
        return new Promise<Reply<SearchResult>>((resolve) => {
          later.push({ query: request.query, resolve: (value) => { resolve({ ok: true, value, meta: META }) } })
        })
      },
      subscribe: () => () => undefined,
    } as unknown as ReaderClient
    const { result, rerender } = renderHook(({ query }: { query: string }) => useSearch(client, true, query, SCOPE, 'UTC'), { initialProps: { query: 'we' } })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    expect(result.current.error).toMatchObject({ kind: 'internal' })
    // A new key: searching, and the old error gone at once.
    rerender({ query: 'web' })
    expect(result.current).toMatchObject({ loading: true, error: null })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    // Another key aborts the 'web' call; its reply, landing late, must not show.
    rerender({ query: 'webh' })
    await act(async () => {
      later[0]?.resolve(fullResult())
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current).toMatchObject({ result: null, loading: true })
  })

  it('reads as loading from the first render after a key, and drops the list when the new query fails', async () => {
    let failNext = false
    const later: ((r: Reply<SearchResult>) => void)[] = []
    const client = {
      search: () =>
        failNext
          ? Promise.resolve({ ok: false, error: { kind: 'internal', why: 'disk full' } })
          : new Promise<Reply<SearchResult>>((resolve) => {
              later.push(resolve)
            }),
      subscribe: () => () => undefined,
    } as unknown as ReaderClient
    const renders: { query: string; state: SearchState }[] = []
    const { result, rerender } = renderHook(({ query }: { query: string }) => {
      const state = useSearch(client, true, query, SCOPE, 'UTC')
      renders.push({ query, state })
      return state
    }, { initialProps: { query: 'we' } })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    await act(async () => {
      later[0]?.({ ok: true, value: fullResult(), meta: META })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(result.current.result).not.toBeNull()
    // The very first render with the new query, before any effect has run, already reads loading.
    rerender({ query: 'wex' })
    expect(renders.find((r) => r.query === 'wex')?.state.loading).toBe(true)
    // That query fails: the error stands alone, with no list from the query before.
    failNext = true
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    expect(result.current).toMatchObject({ result: null, loading: false, error: { kind: 'internal' } })
  })

  it('marks each call and reply with counts only', async () => {
    const s = searchClient()
    const calls = performance.getEntriesByName('runs:palette-call').length
    const replies = performance.getEntriesByName('runs:palette-reply').length
    const { rerender } = renderHook(({ query }: { query: string }) => useSearch(s.client, true, query, SCOPE, 'UTC'), { initialProps: { query: 'a' } })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    rerender({ query: 'ab' })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    await act(async () => {
      s.pending[1]?.resolve(fullResult())
      await vi.advanceTimersByTimeAsync(0)
    })
    const callMarks = performance.getEntriesByName('runs:palette-call').slice(calls) as PerformanceMark[]
    const replyMarks = performance.getEntriesByName('runs:palette-reply').slice(replies) as PerformanceMark[]
    expect(callMarks.map((m) => m.detail as unknown)).toEqual([
      { seq: 1, queryLength: 1 },
      { seq: 2, queryLength: 2 },
    ])
    expect(replyMarks.map((m) => (m.detail as Record<string, unknown>)['error'] ?? 'ok')).toEqual(['cancelled', 'ok'])
    expect(replyMarks[1]?.detail).toMatchObject({ seq: 2, ok: true, runs: 3, matched: 3, days: 0, files: 2, tools: 1, suggestions: 1 })
  })

  it('asks again when the index changes while it shows matches', async () => {
    const s = searchClient()
    renderHook(() => useSearch(s.client, true, 'retry', SCOPE, 'UTC'))
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    expect(s.pending).toHaveLength(1)
    act(() => {
      s.emit({ kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' })
    })
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    expect(s.pending).toHaveLength(2)
    expect(s.pending[0]?.signal?.aborted).toBe(true)
  })

  it('reads as loading from the first render after index-changed or a scope change', async () => {
    const s = searchClient()
    const renders: { indexTick: number; range: SearchScope['range']; loading: boolean }[] = []
    let indexTick = 0
    const { rerender } = renderHook(
      ({ scope }: { scope: SearchScope }) => {
        const state = useSearch(s.client, true, 'retry', scope, 'UTC')
        renders.push({ indexTick, range: scope.range, loading: state.loading })
        return state
      },
      { initialProps: { scope: SCOPE } },
    )
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    await act(async () => {
      s.pending[0]?.resolve(fullResult())
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(renders.at(-1)?.loading).toBe(false)

    // Right after index-changed, the very first render (before effects run) must read loading.
    indexTick = 1
    act(() => {
      s.emit({ kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' })
    })
    expect(renders.find((r) => r.indexTick === 1)?.loading).toBe(true)

    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS))
    await act(async () => {
      s.pending[1]?.resolve(fullResult())
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(renders.at(-1)?.loading).toBe(false)

    // Right after a scope change, the very first render (before effects run) must read loading.
    rerender({ scope: { ...SCOPE, range: '7d' } })
    expect(renders.find((r) => r.range === '7d')?.loading).toBe(true)
  })
})

/* ------------------------------------------------------------ the palette -- */

function renderPalette(props: Partial<Parameters<typeof SearchPalette>[0]> = {}) {
  const picked: string[] = []
  const closed: boolean[] = []
  const queries: string[] = []
  render(
    <SearchPalette
      open
      query="webhook"
      results={fullResult()}
      recent={[]}
      onOpenChange={(open) => closed.push(open)}
      onQueryChange={(q) => queries.push(q)}
      onSelectRun={(r) => picked.push(`run ${r.runId}`)}
      onSelectFile={(f) => picked.push(`file ${f.path}`)}
      onSelectTool={(t) => picked.push(`tool ${t.rawToolName}`)}
      onApplyFilter={(f) => picked.push(`filter ${f.id}`)}
      {...props}
    />,
  )
  return { picked, closed, queries }
}

describe('SearchPalette', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => undefined
  })

  it('shows the four sections with their counts, highlights the first run, and marks it ↵ open', () => {
    renderPalette()
    const list = screen.getByRole('listbox')
    expect([...list.querySelectorAll('[data-section]')].map((s) => s.getAttribute('data-section'))).toEqual(['runs', 'files', 'tools', 'filter'])
    expect(within(list).getAllByRole('group')[0]?.textContent).toMatch(/^RUNS3/)
    const options = within(list).getAllByRole('option')
    expect(options).toHaveLength(7)
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    expect(options[0]?.textContent).toContain('Add retry to webhook sender · web-app · ')
    expect(options[0]?.textContent).toContain(OPEN_HINT)
    expect(options[3]?.textContent).toBe('…/src/webhooks/sender.ts3')
    expect(options[5]?.textContent).toBe('Bash2')
    expect(options[6]?.textContent).toBe('project: billing-api')
    expect(screen.getByRole('combobox').getAttribute('aria-activedescendant')).toBe(options[0]?.id)
  })

  it('walks every item across the sections with the arrows, and Enter picks the highlighted one', async () => {
    const user = userEvent.setup()
    const { picked } = renderPalette()
    const input = screen.getByRole('combobox')
    expect(document.activeElement).toBe(input)
    await user.keyboard('{Enter}')
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}')
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    // Down stops on the last item, Up on the first.
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}')
    for (let i = 0; i < 9; i += 1) await user.keyboard('{ArrowUp}')
    await user.keyboard('{Enter}')
    expect(picked).toEqual(['run run-1', `file ${FILE}`, 'tool Bash', 'filter project:/home/dev/projects/billing-api', 'run run-1'])
    // Only the highlighted run shows ↵ open.
    await user.keyboard('{ArrowDown}')
    const options = screen.getAllByRole('option')
    expect(options.filter((o) => o.textContent.includes(OPEN_HINT))).toEqual([options[1]])
  })

  it('opens nothing on Enter while a new query is still on its way', async () => {
    const user = userEvent.setup()
    // The list still holds the last query's reply; the new one has not landed.
    const { picked } = renderPalette({ loading: true })
    await user.keyboard('{Enter}')
    expect(picked).toEqual([])
  })

  it('picks nothing on click while a new query is still on its way', async () => {
    const user = userEvent.setup()
    const { picked } = renderPalette({ loading: true })
    const first = screen.getAllByRole('option')[0]
    if (first === undefined) throw new Error('Expected options')
    await user.click(first)
    expect(picked).toEqual([])
  })

  it('picks on a click, and follows the pointer', async () => {
    const user = userEvent.setup()
    const { picked } = renderPalette()
    const [, , , file, , tool] = screen.getAllByRole('option')
    if (file === undefined || tool === undefined) throw new Error('Expected seven options')
    await user.hover(tool)
    expect(tool.getAttribute('aria-selected')).toBe('true')
    await user.click(file)
    expect(picked).toEqual([`file ${FILE}`])
  })

  it('says when nothing matches, while it searches, and when the search failed', () => {
    const { unmount } = render(
      <SearchPalette
        open
        query=" zqx "
        results={resultOf([])}
        recent={[]}
        onOpenChange={() => undefined}
        onQueryChange={() => undefined}
        onSelectRun={() => undefined}
        onSelectFile={() => undefined}
        onSelectTool={() => undefined}
        onApplyFilter={() => undefined}
      />,
    )
    expect(screen.getByTestId('search-palette-empty').textContent).toBe(emptyText('zqx'))
    expect(emptyText('zqx')).toBe("No matching runs, files, or tools for 'zqx'")
    unmount()
    renderPalette({ loading: true, error: 'Search failed (internal).' })
    expect(screen.getByTestId('search-palette-loading').textContent).toBe(SEARCHING_TEXT)
    expect(screen.getByRole('alert').textContent).toBe('Search failed (internal).')
  })

  it('lists recent runs with an empty query, and hands each key to onQueryChange', async () => {
    const user = userEvent.setup()
    const { queries, picked } = renderPalette({ query: '', results: fullResult(), recent: [row(7, { title: 'Newest run' })] })
    expect(screen.getByRole('listbox').textContent).toMatch(/^RECENT RUNSNewest run/)
    await user.keyboard('x')
    expect(queries).toEqual(['x'])
    await user.keyboard('{Enter}')
    expect(picked).toEqual(['run run-7'])
  })

  it('closes on Esc and on its × button', async () => {
    const user = userEvent.setup()
    const { closed } = renderPalette()
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Close search' }))
    expect(closed).toEqual([false, false])
  })
})

/* -------------------------------------------- the rings: galaxy and strip -- */

let rafQueue = new Map<number, FrameRequestCallback>()
let nextRaf = 1
function runFrames(): void {
  for (let i = 0; i < 40 && rafQueue.size > 0; i += 1) {
    const due = [...rafQueue.values()]
    rafQueue = new Map()
    for (const callback of due) callback(performance.now())
  }
}

interface Arc {
  readonly x: number
  readonly y: number
  readonly r: number
  readonly style: string
  readonly alpha: number
}

function fakeContext(arcs: Arc[], rects: string[]): CanvasRenderingContext2D {
  let style = ''
  const ctx = {
    set strokeStyle(v: string) {
      style = `stroke:${v}`
    },
    set fillStyle(v: string) {
      style = `fill:${v}`
    },
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    setTransform: () => undefined,
    clearRect: () => {
      arcs.length = 0
      rects.length = 0
    },
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    arc: (x: number, y: number, r: number) => {
      arcs.push({ x, y, r, style, alpha: ctx.globalAlpha })
    },
    stroke: () => undefined,
    fill: () => undefined,
    roundRect: () => {
      rects.push(style)
    },
    setLineDash: () => undefined,
    fillText: () => undefined,
    measureText: (text: string) => ({ width: text.length * 7 }),
  }
  return ctx as unknown as CanvasRenderingContext2D
}

function stubFrames(): void {
  rafQueue = new Map()
  nextRaf = 1
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextRaf++
    rafQueue.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id)
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {
        // Sizes are fixed in these tests.
      }
      disconnect(): void {
        // Nothing to let go of.
      }
    },
  )
}

function sizedCanvas(width: number, height: number, arcs: Arc[], rects: string[]): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  Object.defineProperty(canvas, 'clientWidth', { get: () => width })
  Object.defineProperty(canvas, 'clientHeight', { get: () => height })
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) })
  vi.spyOn(canvas, 'getContext').mockReturnValue(fakeContext(arcs, rects))
  document.body.append(canvas)
  return canvas
}

const flush = (): Promise<void> =>
  new Promise((done) => {
    queueMicrotask(done)
  })

/** Waits out the 180 ms fade on the real clock the scene reads. */
async function afterFade(): Promise<void> {
  const until = performance.now() + 200
  while (performance.now() < until) {
    runFrames()
    await new Promise((done) => setTimeout(done, 20))
  }
  runFrames()
  await flush()
}

describe('the galaxy under a search', () => {
  beforeEach(stubFrames)

  it('turns every non-match one gray and rings each match white, keeps the tabs, and fades back on close', async () => {
    const arcs: Arc[] = []
    const canvas = sizedCanvas(1000, 600, arcs, [])
    const states: GalaxyFieldState[] = []
    const scene = new GalaxyScene(canvas, { palette: readPalette(null), onState: (s) => states.push(s) })
    const view = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 30), runsOf(30)), galaxy(project('/p/b', 'beta', 300, 0, 10), runsOf(10, 100))])
    scene.setView(view, { range: '30d', indexVersion: 1, scanning: false }, true)
    runFrames()
    await flush()
    const colorsBefore = new Set(arcs.filter((a) => a.style.startsWith('fill:')).map((a) => a.style))
    const marks = performance.getEntriesByName('runs:search-frame').length

    const matched = new Set(['run-3', 'run-7', 'run-104'])
    scene.setSearch({ seq: 4, runIds: matched })
    await afterFade()
    const s = scene.state()
    expect([s.searchActive, s.searchMatched, s.searchRings, s.labels, s.dots]).toEqual([true, 3, 3, 2, 40])
    const fills = arcs.filter((a) => a.style.startsWith('fill:'))
    // At rest: 37 gray dots and 3 white ones, and no model color left.
    expect(fills.filter((a) => a.style === 'fill:#3A3F48')).toHaveLength(37)
    expect(fills.filter((a) => a.style === 'fill:#FFFFFF')).toHaveLength(3)
    expect(fills.filter((a) => a.style !== 'fill:#3A3F48' && a.style !== 'fill:#FFFFFF')).toHaveLength(0)
    const rings = arcs.filter((a) => a.style === 'stroke:#FFFFFF')
    expect(rings).toHaveLength(3)
    expect(rings.every((ring) => fills.some((f) => f.style === 'fill:#FFFFFF' && f.x === ring.x && f.y === ring.y && Math.abs(ring.r - f.r - 3) < 1e-9))).toBe(true)
    const mark = (performance.getEntriesByName('runs:search-frame').slice(marks) as PerformanceMark[])[0]
    expect(mark?.detail).toEqual({ seq: 4, active: true, expected: 3, matched: 3, rings: 3 })

    scene.setSearch(null)
    await afterFade()
    expect([scene.state().searchActive, scene.state().searchRings]).toEqual([false, 0])
    expect(new Set(arcs.filter((a) => a.style.startsWith('fill:')).map((a) => a.style))).toEqual(colorsBefore)
    scene.destroy()
  })
})

describe('the strip under a search', () => {
  beforeEach(stubFrames)

  it('grays the days without a match and rings the days with one', async () => {
    const DAY = 86_400_000
    const start = Date.parse('2026-10-23T00:00:00Z')
    const days = Array.from({ length: 10 }, (_, i) => ({ date: instant(start + i * DAY), totalRuns: 2, visibleRuns: 2, runsByFamily: [{ family: 'claude-opus', count: 2 }] }))
    const base = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 10), runsOf(10))])
    const view: IndexView = { ...base, window: { start: instant(start), end: instant(start + 10 * DAY) }, dailyStrip: days }
    const box = document.createElement('div')
    Object.defineProperty(box, 'clientWidth', { get: () => 800 })
    Object.defineProperty(box, 'clientHeight', { get: () => 72 })
    box.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 72, width: 800, height: 72, x: 0, y: 0, toJSON: () => ({}) })
    const arcs: Arc[] = []
    const rects: string[] = []
    const canvas = sizedCanvas(800, 72, arcs, rects)
    box.append(canvas)
    document.body.append(box)
    const states: TimeStripState[] = []
    const scene = new StripScene(box, canvas, {
      palette: readStripPalette(null),
      timeZone: 'UTC',
      handles: { start: document.createElement('div'), end: document.createElement('div') },
      onCommit: () => undefined,
      onState: (s) => states.push(s),
    })
    scene.setView(view, { range: '30d', indexVersion: 1, asOf: start + 10 * DAY })
    runFrames()
    await flush()
    const opus = '#A78BFA'
    expect(arcs.filter((a) => a.style === `fill:${opus}`)).toHaveLength(20)

    scene.setSearch({ seq: 2, byDay: new Map([[start + 2 * DAY, 1], [start + 5 * DAY, 2]]) })
    runFrames()
    await flush()
    const s = scene.state()
    expect([s.searchActive, s.searchDays, s.searchRuns]).toEqual([true, 2, 3])
    expect(arcs.filter((a) => a.style === `fill:${opus}`)).toHaveLength(4)
    expect(arcs.filter((a) => a.style === 'fill:#3A3F48')).toHaveLength(16)
    // The brush frame is one rounded rect; each matched day adds a white one.
    expect(rects.filter((r) => r === 'stroke:#FFFFFF')).toHaveLength(2)

    scene.setSearch(null)
    runFrames()
    await flush()
    expect(arcs.filter((a) => a.style === `fill:${opus}`)).toHaveLength(20)
    expect(scene.state().searchDays).toBe(0)
    scene.destroy()
  })
})

/* ------------------------------------------------------- the app, end to end -- */

function appClient(view: IndexView, answer: (request: SearchRequest) => SearchResult) {
  const indexRequests: IndexViewRequest[] = []
  const searches: SearchRequest[] = []
  const recordRequests: string[] = []
  const ok = <T,>(value: T): Promise<Reply<T>> => Promise.resolve({ ok: true, value, meta: META })
  const sources: SourcesView = { sourceLabelCount: 1, sources: [], storedCopyBytesBySource: {}, storagePolicy: { keepCopy: false, excludePatterns: [], estimatedCopyBytes: 0, storedCopyBytes: 0 } }
  const client = {
    getIndexView: (request: IndexViewRequest) => {
      indexRequests.push(request)
      return ok(view)
    },
    search: (request: SearchRequest) => {
      searches.push(request)
      return ok(answer(request))
    },
    getScanStatus: () => ok(null),
    getSourcesView: () => ok(sources),
    getRecordView: (request: { runId: string }) => {
      recordRequests.push(request.runId)
      const found = answer({} as SearchRequest).runs.find((r) => r.runId === request.runId) ?? row(0)
      return Promise.resolve({ ok: false, error: { kind: 'log-file-missing', runId: found.runId, path: found.rootFilePath, row: found } })
    },
    subscribe: () => () => undefined,
  } as unknown as ReaderClient
  const reader: StartedReader = { client, onNote: () => () => undefined }
  return { reader, indexRequests, searches, recordRequests }
}

describe('the app', () => {
  beforeEach(() => {
    stubFrames()
    Element.prototype.scrollIntoView = () => undefined
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeContext([], []))
    // A canvas with a size, so the field's keys have a view to act on.
    vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    window.location.hash = '#/'
  })

  const view = (): IndexView => viewOf([galaxy(project('/p/a', 'web-app', 0, 0, 12), runsOf(12))])

  it('opens on Ctrl+K, rings the matches, and Enter on a run opens its Record page', async () => {
    const user = userEvent.setup()
    const r = fullResult()
    const app = appClient(view(), () => r)
    render(<App reader={app.reader} />)
    await act(flush)
    expect(screen.queryByTestId('search-palette')).toBeNull()

    await user.keyboard('{Control>}k{/Control}')
    expect(screen.getByTestId('search-palette')).toBeTruthy()
    // An empty query lists the newest runs it already holds and asks nothing.
    expect(screen.getByRole('listbox').textContent).toMatch(/^RECENT RUNS/)
    expect(app.searches).toHaveLength(0)

    await user.keyboard('webhook')
    await act(() => new Promise((done) => setTimeout(done, SEARCH_DEBOUNCE_MS + 40)))
    expect(app.searches.at(-1)?.query).toBe('webhook')
    await act(afterFade)
    const field = JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as GalaxyFieldState
    expect([field.searchActive, field.searchMatched]).toEqual([true, 3])

    await user.keyboard('{Enter}')
    expect(window.location.hash).toBe('#/run/run-1')
    await act(flush)
    expect(screen.queryByTestId('search-palette')).toBeNull()
    // The Record page asks for the run itself; this one's log is gone, so it draws from the row.
    expect(app.recordRequests).toEqual(['run-1'])
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('missing')
    expect(screen.getByTestId('record-title').textContent).toBe('Add retry to webhook sender')
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' }).textContent).toBe('All projects›web-app›Add retry to webhook sender')
  })

  it('keeps F and Esc from the field while open, and Esc closes it and restores the colors', async () => {
    const user = userEvent.setup()
    const snap = vi.spyOn(GalaxyScene.prototype, 'snapNearest')
    const out = vi.spyOn(GalaxyScene.prototype, 'zoomOut')
    const app = appClient(view(), () => fullResult())
    render(<App reader={app.reader} />)
    await act(flush)
    await user.click(screen.getByTestId('topbar-search'))
    await user.keyboard('f')
    await act(() => new Promise((done) => setTimeout(done, SEARCH_DEBOUNCE_MS + 40)))
    runFrames()
    await act(flush)
    expect(snap).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(out).not.toHaveBeenCalled()
    expect(screen.queryByTestId('search-palette')).toBeNull()
    await act(afterFade)
    const field = JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as GalaxyFieldState
    expect(field.searchActive).toBe(false)
    // With the palette shut, F reaches the field again.
    await user.keyboard('f')
    expect(snap).toHaveBeenCalledTimes(1)
  })

  it('turns a picked file, tool or filter into a removable chip that narrows getIndexView', async () => {
    const user = userEvent.setup()
    const app = appClient(view(), () => fullResult())
    render(<App reader={app.reader} />)
    await act(flush)
    expect(screen.queryByTestId('filter-bar')).toBeNull()

    const pick = async (downs: number): Promise<void> => {
      await user.keyboard('{Control>}k{/Control}')
      await user.keyboard('web')
      await act(() => new Promise((done) => setTimeout(done, SEARCH_DEBOUNCE_MS + 40)))
      for (let i = 0; i < downs; i += 1) await user.keyboard('{ArrowDown}')
      await user.keyboard('{Enter}')
      await act(flush)
    }
    await pick(3)
    expect(screen.queryByTestId('search-palette')).toBeNull()
    expect(app.indexRequests.at(-1)?.filters).toEqual([{ kind: 'file', value: FILE }])
    await pick(5)
    await pick(6)
    expect(app.indexRequests.at(-1)?.filters).toEqual([
      { kind: 'file', value: FILE },
      { kind: 'tool', value: 'Bash' },
      { kind: 'project', value: '/home/dev/projects/billing-api' },
    ])
    // The next search carries the chips too.
    await user.keyboard('{Control>}k{/Control}')
    await user.keyboard('x')
    await act(() => new Promise((done) => setTimeout(done, SEARCH_DEBOUNCE_MS + 40)))
    expect(app.searches.at(-1)?.filters).toHaveLength(3)
    await user.keyboard('{Escape}')

    const bar = screen.getByTestId('filter-bar')
    expect(within(bar).getAllByTestId('filter-chip').map((c) => c.textContent)).toEqual(['file: …/src/webhooks/sender.ts×', 'tool: Bash×', 'project: billing-api×'])
    await user.click(within(bar).getByRole('button', { name: 'Remove tool: Bash' }))
    await act(flush)
    expect(app.indexRequests.at(-1)?.filters.map((f) => f.kind)).toEqual(['file', 'project'])
    await user.click(within(screen.getByTestId('filter-reset')).getByRole('button'))
    await act(flush)
    expect(app.indexRequests.at(-1)?.filters).toEqual([])
    expect(screen.queryByTestId('filter-bar')).toBeNull()
  })

  it('opens from the Record page too, where the field is not', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/run/run-9'
    const app = appClient(view(), () => fullResult())
    render(<App reader={app.reader} />)
    await act(flush)
    await user.keyboard('{Control>}k{/Control}')
    expect(screen.getByTestId('search-palette')).toBeTruthy()
    await user.keyboard('web')
    await act(() => new Promise((done) => setTimeout(done, SEARCH_DEBOUNCE_MS + 40)))
    await user.keyboard('{ArrowDown}{Enter}')
    expect(window.location.hash).toBe('#/run/run-2')
  })
})
