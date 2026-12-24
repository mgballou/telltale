import { absPath, dollars, duration, instant, PRICES_VERSION, projectId, runId, sourceId } from 'agent-logs'
import { ScanIndex } from 'agent-logs'
import type { AbsPath, CostEstimate, Project, ScanHost, ScanIndexEntry, Source } from 'agent-logs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeFileAccess } from 'agent-logs/node'

import { teamPlan, writeCorpus } from '../../../scripts/app-check-m2/corpus.ts'

import type { SearchRequest } from '../src/reader/api'
import { checkSearchRequest, SEARCH_HITS_MAX, SearchIndex } from '../src/reader/search'


const PRICED: CostEstimate = { kind: 'priced', dollars: dollars(0.42), priceTableVersion: PRICES_VERSION }

let next = 0
function entry(at: string, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry {
  next += 1
  const start = instant(Date.parse(at))
  return {
    runId: runId(`run-${String(next)}`),
    sourceId: sourceId('src-a'),
    sourceLabel: 'dana-mbp',
    projectId: projectId('/home/dev/projects/web-app'),
    projectName: 'web-app',
    runner: 'claude_code',
    rootFilePath: absPath(`/home/dev/.claude/projects/run-${String(next)}.jsonl`),
    fileFingerprints: [],
    title: 'A run',
    primaryModel: 'claude-opus-5',
    models: [],
    startedAt: start,
    endedAt: instant(Number(start) + 60_000),
    wallDuration: duration(60_000),
    activeDuration: duration(60_000),
    stepCount: 1,
    subAgentCount: 0,
    turnCount: 1,
    waitCount: 0,
    totalWaitDuration: duration(0),
    toolCounts: { Read: 1, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 },
    tokens: { kind: 'unmeasured', why: 'test' },
    tokensByModel: [],
    tokensBySession: [[]],
    tokensTotal: 1000,
    costEstimate: PRICED,
    filesTouched: [],
    toolsUsed: ['Read'],
    ...more,
  }
}

const project = (path: string, name: string): Project => ({
  id: projectId(path),
  name,
  repoRoot: null,
  worktreePaths: [],
  galaxyCenter: { x: 0, y: 0 },
  galaxyRadius: 10,
})

const source = (id: string, label: string, status: Source['status'] = 'ok'): Source => ({
  id: sourceId(id),
  label,
  runner: 'claude_code',
  rootPath: absPath(`/home/dev/${id}`),
  fileCount: 0,
  totalBytes: 0,
  minStartedAt: null,
  maxEndedAt: null,
  lastScannedAt: null,
  malformedLineCount: 0,
  unreadableFileCount: 0,
  unknownEventCount: 0,
  hasRecoveredHistory: false,
  status,
  hasPlanWindow: false,
})

const PROJECTS = [project('/home/dev/projects/web-app', 'web-app'), project('/home/dev/projects/billing-api', 'billing-api')]
const SOURCES = [source('src-a', 'dana-mbp'), source('src-b', 'ci-vm-02', 'warning'), source('src-c', 'ci-vm-02')]

function ask(entries: readonly ScanIndexEntry[], query: string, more: Partial<SearchRequest> = {}) {
  const index = new SearchIndex({ entries, projects: PROJECTS, sources: SOURCES })
  return index.search({
    query,
    limit: 5,
    range: '30d',
    asOf: instant(Date.parse('2026-11-21T12:00:00Z')),
    timeZone: 'UTC',
    hiddenSourceLabels: [],
    filters: [],
    ...more,
  })
}

const README = absPath('/home/dev/projects/billing-api/README.md')
const runs = [
  entry('2026-11-09T10:00:00Z', { title: 'Plan the deployment', rootFilePath: absPath('/home/dev/projects/plan.jsonl'), filesTouched: [absPath('/home/dev/projects/plan.jsonl')] }),
  entry('2026-11-10T10:00:00Z', { title: 'Fix the Login form', toolsUsed: ['Read', 'Edit'], filesTouched: [README] }),
  entry('2026-11-11T10:00:00Z', { title: 'Tidy styles', sourceId: sourceId('src-b'), sourceLabel: 'ci-vm-02', primaryModel: 'gpt-6-luna', toolsUsed: ['shell'] }),
  entry('2026-11-12T10:00:00Z', {
    title: 'Release notes',
    projectId: projectId('/home/dev/projects/billing-api'),
    projectName: 'billing-api',
    toolsUsed: ['Bash', 'Read'],
    filesTouched: [README, README],
    stepCount: 40,
  }),
  entry('2026-11-13T10:00:00Z', { title: 'login retries', sourceId: sourceId('src-c'), sourceLabel: 'ci-vm-02', filesTouched: [absPath('/home/dev/projects/web-app/src/retry.ts')] }),
  entry('2026-09-01T10:00:00Z', { title: 'login long ago' }), // outside 30d
]

const generated: string[] = []
afterEach(() => {
  for (const dir of generated.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('search', () => {
  it('applies the configured search positives to the scanned generated 10,000-run corpus', async () => {
    const asOf = Date.now()
    const dir = mkdtempSync(join(tmpdir(), 'search-corpus-'))
    generated.push(dir)
    const manifest = writeCorpus(dir, teamPlan(10_000, 10_000, asOf))
    const sources: Source[] = manifest.roots.map((root, i) => ({
      id: sourceId(`generated-${String(i)}`), label: root.source, runner: root.runner,
      rootPath: absPath(join(dir, root.path)), fileCount: 0, totalBytes: 0,
      minStartedAt: null, maxEndedAt: null, lastScannedAt: null,
      malformedLineCount: 0, unreadableFileCount: 0, unknownEventCount: 0,
      hasRecoveredHistory: false, status: 'ok', hasPlanWindow: false,
    }))
    const host: ScanHost = {
      gitCommonDir: (cwd: AbsPath) => Promise.resolve(absPath(`${cwd}/.git`)),
      agySummaries: () => Promise.resolve([]),
    }
    const index = ScanIndex.fromSnapshot(null)
    const scanned = await index.update(nodeFileAccess(), host, sources, { now: instant(asOf), mode: 'full' })
    expect(scanned.problems).toEqual([])
    expect(index.entries()).toHaveLength(10_000)

    const runner = readFileSync(new URL('../../../scripts/app-check-m2/search-api.ts', import.meta.url), 'utf8')
    const queries = [...runner.matchAll(/^\s*\{ what: '([^']+)', query: '([^']+)'(?:, expect: '(title|file|none)')? \},?$/gm)]
      .map(([, what, query, outcome]) => ({ what, query, outcome }))
    expect(queries).toHaveLength(10)
    const search = new SearchIndex({ entries: index.entries(), projects: index.projects(), sources })
    for (const { what, query, outcome } of queries) {
      if (query === undefined || outcome === undefined) continue
      const result = search.search({ query, limit: 5, range: 'all', asOf: instant(asOf), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
      if (outcome === 'title') expect(result.runs.some((run) => run.title.toLowerCase().includes(query)), what).toBe(true)
      if (outcome === 'file') expect(result.files.length, what).toBeGreaterThan(0)
      if (outcome === 'none') expect(result.matchedRunIds, what).toHaveLength(0)
    }
  }, 300_000)

  it('runs the configured workload through SearchIndex and confirms title, file and no-match controls', () => {
    const runner = readFileSync(new URL('../../../scripts/app-check-m2/search-api.ts', import.meta.url), 'utf8')
    const queries = [...runner.matchAll(/^\s*\{ what: '([^']+)', query: '([^']+)'(?:, expect: '(title|file|none)')? \},?$/gm)]
      .map(([, what, query, outcome]) => ({ what, query, outcome }))
    expect(queries).toHaveLength(10)
    expect(new Set(queries.map(({ query }) => query)).size).toBe(10)
    for (const { what, query, outcome } of queries) {
      if (query === undefined) throw new Error(`Search query ${String(what)} has no value`)
      const result = ask(runs, query)
      const titleHit = result.runs.some((run) => run.title.toLowerCase().includes(query.toLowerCase()))
      const fileHit = result.files.length > 0
      if (outcome === 'title') expect(titleHit, what).toBe(true)
      if (outcome === 'file') expect(fileHit, what).toBe(true)
      if (outcome === 'none') expect(result.matchedRunIds, what).toHaveLength(0)
    }
  })

  it('ignores case, and ranks a title match over a project or model match, newest first', () => {
    const r = ask(runs, 'LOGIN')
    expect(r.matchedRunIds).toHaveLength(2)
    expect(r.runs.map((x) => x.title)).toEqual(['login retries', 'Fix the Login form'])
    const byProject = ask(runs, 'billing')
    // The project match ranks first; the other run matches through a file path it touched.
    expect(byProject.runs.map((x) => x.title)).toEqual(['Release notes', 'Fix the Login form'])
    expect(byProject.filterSuggestions).toEqual([
      { id: 'project:/home/dev/projects/billing-api', label: 'project: billing-api', kind: 'project', value: '/home/dev/projects/billing-api' },
    ])
  })

  it('ranks title, then project, then model, then file, before date', () => {
    // Each better match is older, so newest-first alone would give the reverse.
    const ranked = [
      entry('2026-11-10T10:00:00Z', { title: 'Billing export' }),
      entry('2026-11-11T10:00:00Z', { title: 'Release notes', projectId: projectId('/home/dev/projects/billing-api'), projectName: 'billing-api' }),
      entry('2026-11-12T10:00:00Z', { title: 'Tidy styles', primaryModel: 'billing-model-1' }),
      entry('2026-11-13T10:00:00Z', { title: 'Docs pass', filesTouched: [README] }),
    ]
    expect(ask(ranked, 'billing').runs.map((x) => x.title)).toEqual(['Billing export', 'Release notes', 'Tidy styles', 'Docs pass'])
  })

  it('counts a file hit in runs, not in steps or touches', () => {
    const r = ask(runs, 'readme')
    expect(r.files).toEqual([{ path: README, runCount: 2 }])
    expect(r.matchedRunIds).toHaveLength(2)
  })

  it('counts a run once when its root log is also listed as a touched file', () => {
    const log = absPath('/home/dev/projects/web-app/run.jsonl')
    const result = ask([entry('2026-11-10T10:00:00Z', { rootFilePath: log, filesTouched: [log] })], '.jsonl')
    expect(result.files).toEqual([{ path: log, runCount: 1 }])
  })

  it('lists tools with their category and run count', () => {
    const r = ask(runs, 'read')
    // Four runs in range use Read: two here, and the factory's default for the other two.
    expect(r.tools).toEqual([{ rawToolName: 'Read', category: 'Read', runCount: 4 }])
  })

  it('narrows to unhidden labels and active filters', () => {
    expect(ask(runs, 'login', { hiddenSourceLabels: ['ci-vm-02'] }).matchedRunIds).toHaveLength(1)
    expect(ask(runs, 'read', { filters: [{ kind: 'project', value: '/home/dev/projects/billing-api' }] }).tools).toEqual([
      { rawToolName: 'Read', category: 'Read', runCount: 1 },
    ])
    expect(ask(runs, 'luna').filterSuggestions.map((s) => s.label)).toEqual(['model: gpt-6-luna'])
    expect(ask(runs, 'ci-vm').filterSuggestions.map((s) => s.label)).toEqual(['source: ci-vm-02'])
  })

  it('caps runs at the limit and files and tools at 20; matchedByDay sums to every match', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      entry(`2026-11-${String(10 + (i % 10)).padStart(2, '0')}T10:00:00Z`, {
        title: `task ${String(i)}`,
        filesTouched: [absPath(`/home/dev/projects/web-app/src/file-${String(i)}.ts`)],
        toolsUsed: [`tool_${String(i)}`],
      }),
    )
    const r = ask(many, 't', { limit: 7 })
    expect(r.runs).toHaveLength(7)
    expect(r.matchedRunIds).toHaveLength(60)
    expect(r.files).toHaveLength(SEARCH_HITS_MAX)
    expect(r.tools).toHaveLength(SEARCH_HITS_MAX)
    expect(r.matchedByDay.reduce((n, d) => n + d.count, 0)).toBe(60)
    expect(r.matchedByDay).toHaveLength(10)
  })

  it('finds nothing for a word that is nowhere', () => {
    const r = ask(runs, 'zebra')
    expect(r).toMatchObject({ runs: [], matchedRunIds: [], matchedByDay: [], files: [], tools: [], filterSuggestions: [] })
  })

  it('refuses an empty query and a bad limit', () => {
    const base = { limit: 5, range: '30d', asOf: Date.parse('2026-11-21T12:00:00Z'), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] }
    expect(checkSearchRequest({ ...base, query: '   ' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'query' } })
    expect(checkSearchRequest({ ...base, query: 'x', limit: -1 })).toMatchObject({ ok: false, error: { field: 'limit' } })
    expect(checkSearchRequest({ ...base, query: 'x', timeZone: 'Nowhere/Else' })).toMatchObject({ ok: false, error: { field: 'timeZone' } })
    expect(checkSearchRequest({ ...base, query: 'x' })).toMatchObject({ ok: true })
  })
})
