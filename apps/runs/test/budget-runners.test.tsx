// @vitest-environment jsdom
// The budget checks (`app-check index-api`, `search-api`) run here in full, over the real
// readouts, the real reader client and the reader's own replies. Only the window is a stand-in:
// a page that fills and clicks the rendered readout. Each replay then spoils one reply and must
// fail at the step that asked for it, so a runner that skips a guard fails this file.
// Every run, name and path is made up.

import { absPath, instant, ScanIndex, sourceId } from 'agent-logs'
import type { AbsPath, Instant, ScanHost, ScanIndexEntry, Source } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { CheckContext } from '../../../scripts/app-check/check-api.ts'
import { MANIFEST, teamPlan, writeCorpus } from '../../../scripts/app-check-m2/corpus.ts'
import type { Manifest } from '../../../scripts/app-check-m2/corpus.ts'
import { runIndexApi } from '../../../scripts/app-check-m2/index-api.ts'
import { runSearchApi, SEARCH_QUERIES } from '../../../scripts/app-check-m2/search-api.ts'
import { IndexReadout } from '../src/index-readout'
import type { EventMessage, IndexFilter, IndexView, IndexViewRequest, ReplyMessage, ReplyMeta, SearchRequest, SearchResult } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkIndexViewRequest, indexViewOf, windowOf } from '../src/reader/index-view'
import type { IndexInputs } from '../src/reader/index-view'
import { checkSearchRequest, SearchIndex } from '../src/reader/search'
import type { Checked } from '../src/reader/wire'
import { SearchReadout } from '../src/search-readout'
import { chipOfFile, chipOfSuggestion, chipOfTool } from '../src/search/filter-chips'
import { entry, PROJECTS } from './project-fixtures'

const META: ReplyMeta = { indexVersion: 1, scanning: false, elapsed: 4 as ReplyMeta['elapsed'] }
/** The runner asks each case 20 times, then once more from the cache. */
const TIMES = 20
const EARLY = 4
const CACHED = TIMES

const scratch: string[] = []
function tempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), name))
  scratch.push(dir)
  return dir
}
const removeScratch = (): void => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
}

const homeZone = process.env['TZ']
/** The clock and the zone the page and the runner both read. */
function setClock(asOf: number, timeZone: string): void {
  process.env['TZ'] = timeZone
  vi.useFakeTimers({ toFake: ['Date'], now: asOf })
}

afterEach(() => {
  cleanup()
  performance.clearMarks()
  vi.useRealTimers()
  if (homeZone === undefined) delete process.env['TZ']
  else process.env['TZ'] = homeZone
})

/** What a replay may do to a reply: `i` counts the replies to requests alike but for `asOf`, the cached repeat last. */
interface Replays {
  readonly index?: (request: IndexViewRequest, i: number, real: Checked<IndexView>) => Checked<IndexView>
  readonly search?: (request: SearchRequest, i: number, real: SearchResult) => SearchResult
}

/** The real client over a transport that answers with the reader's own functions. */
function clientOver(inputs: IndexInputs, replays: Replays) {
  const search = new SearchIndex(inputs)
  const asked = new Map<string, number>()
  const count = (request: IndexViewRequest | SearchRequest): number => {
    const key = JSON.stringify({ ...request, asOf: 0 })
    const i = asked.get(key) ?? 0
    asked.set(key, i + 1)
    return i
  }
  const index = (params: unknown): Checked<IndexView> => {
    const request = checkIndexViewRequest(params)
    if (!request.ok) return request
    const real = indexViewOf(request.value, inputs)
    return replays.index?.(request.value, count(request.value), real) ?? real
  }
  const found = (params: unknown): Checked<SearchResult> => {
    const request = checkSearchRequest(params)
    if (!request.ok) return request
    const real = search.search(request.value)
    return { ok: true, value: replays.search?.(request.value, count(request.value), real) ?? real }
  }
  let hear: (message: ReplyMessage | EventMessage) => void = () => undefined
  return readerClient({
    send(message) {
      if ('cancel' in message) return
      const reply = message.call === 'search' ? found(message.params) : index(message.params)
      queueMicrotask(() => {
        hear(reply.ok ? { id: message.id, ok: true, result: reply.value, meta: META } : { id: message.id, ok: false, error: reply.error })
      })
    },
    onMessage(handler) {
      hear = handler
      return () => undefined
    },
  })
}

/** Runs one check over its rendered readout, naming the step that fails as the driver does. */
async function drive(run: (ctx: CheckContext) => Promise<void>, inputs: IndexInputs, profile: string, args: readonly string[], replays: Replays = {}): Promise<string[]> {
  const reader = { client: clientOver(inputs, replays), onNote: () => () => undefined }
  render(<><IndexReadout reader={reader} /><SearchReadout reader={reader} /></>)
  const steps: string[] = []
  const page = {
    waitForLoadState: () => Promise.resolve(),
    // The page is this one: its marks are read by the check's own page code.
    evaluate: (code: string | (() => unknown)): Promise<unknown> => Promise.resolve(typeof code === 'string' ? (0, eval)(code) : code()),
    reload: () => {
      performance.mark('runs:reader-event', { detail: { kind: 'scan-finished', outcome: 'done', elapsed: 5 } })
      return Promise.resolve()
    },
    getByTestId: (id: string) => ({
      waitFor: () => Promise.resolve(),
      fill: (value: string) => {
        fireEvent.change(screen.getByTestId(id), { target: { value } })
        return Promise.resolve()
      },
      click: () => act(async () => {
        fireEvent.click(screen.getByTestId(id))
        await Promise.resolve()
      }),
    }),
  }
  const ctx = {
    page, profile, args, timeoutSeconds: 5,
    info: () => undefined,
    timing: () => undefined,
    screenshot: () => Promise.resolve('none.png'),
    step: async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
      steps.push(name)
      try {
        return await fn()
      } catch (thrown) {
        throw new Error(`[${name}] ${thrown instanceof Error ? thrown.message : String(thrown)}`, { cause: thrown })
      }
    },
  } as unknown as CheckContext
  await run(ctx)
  return steps
}

function sourceOf(id: string, label: string, rootPath: AbsPath, runner: Source['runner']): Source {
  return {
    id: sourceId(id), label, runner, rootPath, fileCount: 0, totalBytes: 0,
    minStartedAt: null, maxEndedAt: null, lastScannedAt: null, malformedLineCount: 0, unreadableFileCount: 0,
    unknownEventCount: 0, hasRecoveredHistory: false, status: 'ok', hasPlanWindow: false,
  }
}

/** Writes the snapshot and the manifest the index check reads from the profile. */
function writeProfile(entries: readonly ScanIndexEntry[], manifest: Manifest | null): string {
  const profile = tempDir('budget-profile-')
  mkdirSync(join(profile, 'data'))
  mkdirSync(join(profile, 'corpus'))
  writeFileSync(join(profile, 'data', 'scan-index.json'), JSON.stringify({ entries }))
  if (manifest !== null) writeFileSync(join(profile, 'corpus', MANIFEST), JSON.stringify(manifest))
  return profile
}

/** A complete generated corpus through the Node scan. */
async function scannedCorpus(runs: number, asOf: number): Promise<{ readonly inputs: IndexInputs; readonly manifest: Manifest }> {
  const dir = tempDir('budget-corpus-')
  const manifest = writeCorpus(dir, teamPlan(runs, 10_000, asOf))
  const sources = manifest.roots.map((root, i) => sourceOf(`generated-${String(i)}`, root.source, absPath(join(dir, root.path)), root.runner))
  const host: ScanHost = { gitCommonDir: (cwd: AbsPath) => Promise.resolve(absPath(`${cwd}/.git`)), agySummaries: () => Promise.resolve([]) }
  const index = ScanIndex.fromSnapshot(null)
  const scanned = await index.update(nodeFileAccess(), host, sources, { now: instant(asOf), mode: 'full' })
  expect(scanned.problems).toEqual([])
  expect(index.entries()).toHaveLength(runs)
  return { inputs: { entries: index.entries(), projects: index.projects(), sources }, manifest }
}

/** The same reader without one run: a reply that succeeds and reports fewer runs. */
const without = (inputs: IndexInputs, run: ScanIndexEntry): IndexInputs => ({ ...inputs, entries: inputs.entries.filter((e) => e !== run) })

describe('the search budget runner over the generated 10,000-run corpus', () => {
  const asOf = Date.UTC(2026, 11, 3, 12)
  let inputs: IndexInputs
  beforeAll(async () => {
    inputs = (await scannedCorpus(10_000, asOf)).inputs
  }, 300_000)
  afterAll(removeScratch)

  it('passes on real replies', async () => {
    setClock(asOf, 'UTC')
    const steps = await drive(runSearchApi, inputs, '', ['--corpus'])
    for (const { what } of SEARCH_QUERIES) expect(steps).toContain(`search ${what}: 20 requests`)
  }, 120_000)

  it.each(SEARCH_QUERIES.flatMap((q) => (q.expect === undefined ? [] : [EARLY, TIMES - 1].map((at) => ({ ...q, expect: q.expect, at })))))(
    'fails $query when reply $at loses its $expect evidence',
    async ({ what, query, expect: evidence, at }) => {
      setClock(asOf, 'UTC')
      const replay = drive(runSearchApi, inputs, '', ['--corpus'], {
        search: (request, i, real) => {
          if (request.query !== query || i !== at) return real
          if (evidence === 'file') return { ...real, files: [] }
          if (evidence === 'title') return { ...real, runs: real.runs.filter((r) => !r.title.toLowerCase().includes(query)) }
          const [run] = inputs.entries
          if (run === undefined) throw new Error('no run')
          return { ...real, matchedRunIds: [run.runId], matchedByDay: [{ date: run.startedAt, count: 1 }] }
        },
      })
      await expect(replay).rejects.toThrow(new RegExp(`^\\[search ${what}: 20 requests\\] Search `))
    },
    120_000,
  )

  it('lists only hits whose filter shows the runs they count, and no log path', () => {
    const search = new SearchIndex(inputs)
    const scope = { range: 'all', asOf: instant(asOf), timeZone: 'UTC', hiddenSourceLabels: [] } as const
    const shownBy = (filter: IndexFilter): number => {
      const view = indexViewOf({ ...scope, brush: null, filters: [filter] }, inputs)
      if (!view.ok) throw new Error(JSON.stringify(view.error))
      return view.value.projectGalaxies.reduce((n, g) => n + g.visibleRuns, 0)
    }
    const logs = new Set(inputs.entries.flatMap((e) => e.fileFingerprints.map((f) => String(f.path))))
    for (const { what, query } of SEARCH_QUERIES) {
      const result = search.search({ ...scope, query, limit: 500, filters: [] })
      for (const hit of result.files) {
        expect(logs.has(hit.path), what).toBe(false)
        expect(shownBy(chipOfFile(hit).filter), `${what}: ${hit.path}`).toBe(hit.runCount)
      }
      for (const hit of result.tools) expect(shownBy(chipOfTool(hit).filter), `${what}: ${hit.rawToolName}`).toBe(hit.runCount)
      for (const s of result.filterSuggestions) expect(shownBy(chipOfSuggestion(s).filter), `${what}: ${s.id}`).toBeGreaterThan(0)
      const text = JSON.stringify(result)
      expect(text, what).not.toContain('rootFilePath')
      for (const run of inputs.entries.slice(0, 50)) expect(text.includes(run.rootFilePath), what).toBe(false)
    }
    const touched = search.search({ ...scope, query: '.jsonl', limit: 5, filters: [] }).files
    expect(touched.map((hit) => [hit.path.split('/').at(-1), hit.runCount])).toEqual([['invoice-eu.jsonl', 1]])
  }, 120_000)
})

/** One source, its runs, and the profile that says so. */
function smallCase(starts: readonly string[], corpus: boolean): { readonly inputs: IndexInputs; readonly profile: string; readonly runs: readonly ScanIndexEntry[] } {
  const runs = starts.map((at) => entry(at, { sourceLabel: 'host-a' }))
  const inputs = { entries: runs, projects: PROJECTS, sources: [sourceOf('src-a', 'host-a', absPath('/home/dev/host-a'), 'claude_code')] }
  const manifest: Manifest = {
    runs: runs.length, byRunner: { claude_code: runs.length, codex: 0, agy: 0 }, projects: 1, files: 0, transcripts: 0, subAgents: 0, bytes: 0,
    roots: [{ source: 'host-a', runner: 'claude_code', path: 'host-a/claude', runs: runs.length }], rivers: [],
  }
  return { inputs, runs, profile: writeProfile(runs, corpus ? manifest : null) }
}

const FAILED = { ok: false, error: { kind: 'invalid-request', field: 'range', reason: 'made-up failure' } } as unknown as Checked<IndexView>
const labelsHidden = (request: IndexViewRequest): boolean => request.hiddenSourceLabels.length > 0

describe('the index budget runner', () => {
  afterEach(removeScratch)

  it('passes on a complete scanned corpus', async () => {
    const asOf = Date.UTC(2026, 11, 3, 12)
    const { inputs, manifest } = await scannedCorpus(300, asOf)
    setClock(asOf, 'UTC')
    const steps = await drive(runIndexApi, inputs, writeProfile(inputs.entries, manifest), ['--corpus'])
    expect(steps.at(-1)).toBe('screenshot')
  }, 60_000)

  // Clock changes that move the first day of a range: midnight skipped, midnight twice, a whole
  // date skipped. The runs sit on the reader's own boundary and one second before it.
  it.each([
    ['7d', 'America/Santiago', '2026-09-12T16:00:00Z', '2026-09-06T04:00:00.000Z'],
    ['30d', 'America/Santiago', '2026-10-05T16:00:00Z', '2026-09-06T04:00:00.000Z'],
    ['7d', 'Asia/Beirut', '2026-04-04T10:00:00Z', '2026-03-28T22:00:00.000Z'],
    ['7d', 'America/Havana', '2026-11-07T16:00:00Z', '2026-11-01T04:00:00.000Z'],
    ['7d', 'Australia/Sydney', '2026-04-11T10:00:00Z', '2026-04-04T13:00:00.000Z'],
    ['7d', 'America/Danmarkshavn', '1996-01-07T12:00:00Z', '1996-01-01T03:00:00.000Z'],
    ['7d', 'Pacific/Apia', '2012-01-04T12:00:00Z', '2011-12-29T10:00:00.000Z'],
  ] as const)('accepts complete %s replies in %s at %s', async (range, timeZone, asOfText, startText) => {
    const asOf = Date.parse(asOfText)
    const start = Number(windowOf(range, asOf, timeZone, null, null).start)
    expect(new Date(start).toISOString()).toBe(startText)
    const { inputs, profile } = smallCase([new Date(start - 1000).toISOString(), startText, new Date(asOf - 60_000).toISOString()], true)
    setClock(asOf, timeZone)
    const counted = new Map<string, number>()
    const steps = await drive(runIndexApi, inputs, profile, ['--corpus'], {
      index: (request, _i, real) => {
        if (real.ok && request.brush === null && !labelsHidden(request)) counted.set(request.range, real.value.projectGalaxies.reduce((n, g) => n + g.totalRuns, 0))
        return real
      },
    })
    expect(steps.at(-1)).toBe('screenshot')
    expect([counted.get(range), counted.get('all')]).toEqual([2, 3])
  }, 30_000)

  const SANTIAGO = ['2026-09-06T04:30:00Z', '2026-09-12T15:30:00Z', '2026-09-12T15:45:00Z']
  const spoiled = [
    ['an early failed reply', EARLY, 'failed', /A reply failed/],
    ['an early reply missing a run', EARLY, 'short', /range (reports 2 runs|holds 2 runs)/],
    ['the last timed reply missing a run', TIMES - 1, 'short', /differs from the reply it repeats|range (reports|holds)/],
    ['a failed cached repeat', CACHED, 'failed', /The cached repeat failed/],
    ['a cached repeat missing a run', CACHED, 'short', /The cached repeat differs/],
  ] as const

  it.each((['7d', 'all'] as const).flatMap((range) => spoiled.map(([what, at, how, message]) => ({ range, what, at, how, message }))))(
    'fails $range on $what',
    async ({ range, at, how, message }) => {
      setClock(Date.parse('2026-09-12T16:00:00Z'), 'America/Santiago')
      const { inputs, profile, runs } = smallCase(SANTIAGO, true)
      const [first] = runs
      if (first === undefined) throw new Error('no run')
      const failure: unknown = await drive(runIndexApi, inputs, profile, ['--corpus'], {
        index: (request, i, real) => {
          if (request.range !== range || request.brush !== null || i !== at) return real
          return how === 'failed' ? FAILED : indexViewOf(request, without(inputs, first))
        },
      }).catch((thrown: unknown) => thrown)
      expect(String(failure)).toContain(`[getIndexView ${range}: 20 requests and a cached one]`)
      expect(String(failure)).toMatch(message)
    },
  )

  it.each([
    ['an early failed reply', EARLY, 'failed', 'source filter 1: A reply failed'],
    ['an early reply missing a run', EARLY, 'short', 'The filter reports 2 runs'],
    ['a failed cached repeat', CACHED, 'failed', 'source filter 1: The cached repeat failed'],
    ['a cached repeat missing a run', CACHED, 'short', 'source filter 1: The cached repeat differs'],
  ] as const)('fails a source filter on %s', async (_what, at, how, message) => {
    setClock(Date.parse('2026-09-12T16:00:00Z'), 'America/Santiago')
    const { inputs, profile, runs } = smallCase(SANTIAGO, false)
    const [first] = runs
    if (first === undefined) throw new Error('no run')
    // The step before asks the same request twice.
    const replay = drive(runIndexApi, inputs, profile, [], {
      index: (request, i, real) => (!labelsHidden(request) || i !== at + 2 ? real : how === 'failed' ? FAILED : indexViewOf(request, without(inputs, first))),
    })
    await expect(replay).rejects.toThrow(`[every source filter stays inside the 180 ms fade budget] ${message}`)
  })

  // Sydney's 5 April 2026 lasts 25 hours, 13:00Z to 14:00Z; 13:30Z is 23:30 local, past hour 24.
  describe('brushing a 25-hour day', () => {
    const DAY_START = Date.parse('2026-04-04T13:00:00Z')
    const NOW = Date.parse('2026-04-05T13:45:00Z')
    const RUNS = ['2026-04-04T14:30:00Z', '2026-04-05T13:30:00Z']
    const BRUSH_STEP = /^\[a valid all-range brush stays inside the 250 ms budget\]/

    it('keeps the late run in the reply to the brush the runner sends', async () => {
      setClock(NOW, 'Australia/Sydney')
      const { inputs, profile } = smallCase(RUNS, false)
      const strips = new Set<number>()
      const brushes: { readonly start: Instant; readonly end: Instant; readonly visible: number }[] = []
      await drive(runIndexApi, inputs, profile, [], {
        index: (request, _i, real) => {
          if (real.ok && request.range === 'all') strips.add(real.value.dailyStrip.length)
          if (real.ok && request.brush !== null) brushes.push({ ...request.brush, visible: real.value.projectGalaxies.reduce((n, g) => n + g.visibleRuns, 0) })
          return real
        },
      })
      expect([...strips]).toEqual([1])
      expect(brushes).toHaveLength(TIMES + 1)
      expect(new Set(brushes.map((b) => JSON.stringify(b)))).toEqual(new Set([JSON.stringify({ start: DAY_START, end: NOW, visible: 2 })]))
    })

    it.each([['every reply', null], ['an early reply', EARLY], ['the cached repeat', CACHED]] as const)('fails when %s drops the late run', async (_what, at) => {
      setClock(NOW, 'Australia/Sydney')
      const { inputs, profile, runs } = smallCase(RUNS, false)
      const late = runs[1]
      if (late === undefined) throw new Error('no late run')
      const replay = drive(runIndexApi, inputs, profile, [], {
        index: (request, i, real) => (request.brush === null || request.range !== 'all' || (at !== null && i !== at) ? real : indexViewOf(request, without(inputs, late))),
      })
      await expect(replay).rejects.toThrow(BRUSH_STEP)
    })
  })
})
