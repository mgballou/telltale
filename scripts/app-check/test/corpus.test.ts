import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

import { absPath, assembleClaudeRun, claudeSessionFile, instant, projectId, ScanIndex, sourceId } from 'agent-logs'
import type { AbsPath, CostBreakdown, CostEstimate, RunRecord, ScanHost, Source } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { afterEach, describe, expect, it } from 'vitest'

import { leaksIn, reposIn } from '../../../packages/agent-logs/test/leaks.ts'

import type { Manifest } from '../../app-check-m2/corpus.ts'
import type { RunPlan, Runner } from '../../app-check-m2/corpus.ts'
import type { RiverStats } from '../../app-check-m2/river-runs.ts'
import { runFiles, SPEC_DATASET, specPlan, teamPlan, templateOf, writeCorpus } from '../../app-check-m2/corpus.ts'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function corpus(plan: Parameters<typeof writeCorpus>[1]): { dir: string; manifest: Manifest } {
  const dir = mkdtempSync(join(tmpdir(), 'runs-corpus-'))
  made.push(dir)
  return { dir, manifest: writeCorpus(dir, plan) }
}

/** git as the corpus needs it: every project folder is its own repository. */
const host: ScanHost = {
  gitCommonDir: (cwd: AbsPath) => Promise.resolve(absPath(`${cwd}/.git`)),
  agySummaries: () => Promise.resolve([]),
}

async function indexOf(dir: string, manifest: Manifest): Promise<ScanIndex> {
  const sources: Source[] = manifest.roots.map((r, i) => ({
    id: sourceId(`src-${String(i)}`),
    label: r.source,
    runner: r.runner,
    rootPath: absPath(join(dir, r.path)),
    fileCount: 0,
    totalBytes: 0,
    minStartedAt: null,
    maxEndedAt: null,
    lastScannedAt: null,
    malformedLineCount: 0,
    unreadableFileCount: 0,
    unknownEventCount: 0,
    hasRecoveredHistory: false,
    status: 'ok',
    hasPlanWindow: false,
  }))
  const index = ScanIndex.fromSnapshot(null)
  const update = await index.update(nodeFileAccess(), host, sources, { now: instant(Date.UTC(2026, 11, 3)), mode: 'full' })
  expect(update.problems).toEqual([])
  return index
}

const count = (xs: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const x of xs) out[x] = (out[x] ?? 0) + 1
  return out
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

function treeBytes(dir: string): Map<string, Buffer> {
  return new Map(filesUnder(dir).map((file) => [file.slice(dir.length + 1), readFileSync(file)]))
}

/** Every key path in a JSON value, arrays by position: what a rewrite must never change. */
function keyPaths(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => keyPaths(v, `${at}[${String(i)}]`))
  if (typeof value === 'object' && value !== null) return Object.entries(value).flatMap(([k, v]) => [`${at}.${k}`, ...keyPaths(v, `${at}.${k}`)])
  return []
}

const tokenCounts = (text: string): number[] => [...text.matchAll(/"([a-z0-9_]*tokens)":(\d+)/g)].map((m) => Number(m[2]))

describe('the template rewrite', () => {
  it.each<Runner>(['claude_code', 'codex', 'agy'])('keeps the keys of every %s line, and scales every token count', (runner) => {
    const t = templateOf(runner)
    const plan: RunPlan = { runner, source: 'host-a', project: 'proj-07', model: 'claude-opus-5', startedAt: Date.UTC(2026, 2, 3, 9), tokenScale: 37, subAgents: true }
    const files = runFiles(plan, 1234, t)
    expect(files).toHaveLength(t.files.length)
    files.forEach((f, i) => {
      const before = t.files[i]?.text.split('\n').filter((l) => l.length > 0) ?? []
      const after = f.text.split('\n').filter((l) => l.length > 0)
      expect(after).toHaveLength(before.length)
      after.forEach((line, j) => {
        expect(keyPaths(JSON.parse(line)), `${f.path} line ${String(j + 1)}`).toEqual(keyPaths(JSON.parse(before[j] ?? '{}')))
      })
      const was = tokenCounts(t.files[i]?.text ?? '')
      expect(tokenCounts(f.text)).toEqual(was.map((n) => Math.round(n * 37)))
    })
  })
})

const amountOf = (cost: CostEstimate): number | undefined =>
  cost.kind === 'priced' ? cost.dollars : cost.kind === 'unpriced' ? cost.partialDollars : undefined

function reconciles(breakdown: CostBreakdown | undefined, estimate: CostEstimate, tokens: number): boolean {
  if (breakdown === undefined) return false
  return [breakdown.byKind, breakdown.byModel].every((lines) => {
    const amounts = lines.flatMap((row) => row.dollars === undefined ? [] : [row.dollars])
    const expected = amountOf(estimate)
    return lines.reduce((sum, row) => sum + row.tokens, 0) === tokens &&
      (expected === undefined ? amounts.length === 0 : Math.abs(amounts.reduce((sum, value) => sum + value, 0) - expected) < 1e-8)
  })
}

describe('the corpus generator', () => {
  // It indexes the whole spec dataset: 3 to 4 s on a quiet machine, past vitest's 5 s default
  // when other agents load it (seen twice on 3 Dec at load 11 to 12).
  it('writes the spec dataset, and the reader finds its exact counts', async () => {
    const { dir, manifest } = corpus(specPlan())
    expect(manifest.runs).toBe(SPEC_DATASET.runs)
    const index = await indexOf(dir, manifest)
    const entries = index.entries()
    expect(entries).toHaveLength(SPEC_DATASET.runs)
    expect(entries.filter((entry) => !reconciles(entry.costBreakdown, entry.costEstimate, entry.tokensTotal)).length).toBe(0)

    const names = new Map(index.projects().map((p) => [p.id, p.name]))
    expect(count(entries.map((e) => names.get(e.projectId) ?? '?'))).toEqual(SPEC_DATASET.projects)
    expect(count(entries.map((e) => e.primaryModel ?? '?'))).toEqual(SPEC_DATASET.models)
    const labels = new Map(manifest.roots.map((r, i) => [`src-${String(i)}`, r.source]))
    expect(count(entries.map((e) => labels.get(e.sourceId) ?? '?'))).toEqual(SPEC_DATASET.sources)

    const first = Math.min(...entries.map((e) => Number(e.startedAt)))
    const last = Math.max(...entries.map((e) => Number(e.startedAt)))
    expect(first).toBeGreaterThanOrEqual(SPEC_DATASET.from)
    expect(last).toBeLessThan(SPEC_DATASET.from + SPEC_DATASET.days * 86_400_000)
  }, 30_000)

  it('writes the team corpus the reader indexes run for run, the same bytes each time', async () => {
    const asOf = Date.UTC(2026, 11, 3, 1, 5)
    const plan = teamPlan(300, 10_000, asOf)
    const { dir, manifest } = corpus(plan)
    const index = await indexOf(dir, manifest)
    expect(index.entries()).toHaveLength(300)
    // Every run lands in a project the generator wrote, Antigravity's through history.jsonl.
    expect(new Set(index.projects().map((p) => p.name))).toEqual(new Set(plan.map((r) => r.project)))
    expect(manifest.byRunner.claude_code + manifest.byRunner.codex + manifest.byRunner.agy).toBe(300)
    expect(manifest.subAgents).toBeGreaterThan(0)
    const again = corpus(teamPlan(300, 10_000, asOf))
    expect(treeBytes(again.dir)).toEqual(treeBytes(dir))
  })

  it.each([Date.UTC(2024, 0, 15, 9), Date.UTC(2032, 6, 20, 18)])(
    'keeps the team plan populated in nested recent ranges at %s',
    (asOf) => {
      const plan = teamPlan(3, 10_000, asOf)
      const [dayRun, weekRun, monthRun] = plan.map((run) => run.startedAt)
      expect(dayRun).toBeGreaterThan(asOf - 86_400_000)
      expect(dayRun).toBeLessThanOrEqual(asOf)
      expect(weekRun).toBeGreaterThan(asOf - 7 * 86_400_000)
      expect(weekRun).toBeLessThanOrEqual(asOf - 86_400_000)
      expect(monthRun).toBeGreaterThan(asOf - 30 * 86_400_000)
      expect(monthRun).toBeLessThanOrEqual(asOf - 7 * 86_400_000)
    },
  )

  it('never puts a generated start after an early-morning reference time', () => {
    const asOf = Date.UTC(2026, 11, 3, 0, 5)
    const plan = teamPlan(100, 10_000, asOf)
    expect(plan.every((run) => run.startedAt <= asOf)).toBe(true)
  })

  it('writes 10,000 runs that the reader parses without file errors', async () => {
    const { dir, manifest } = corpus(teamPlan(10_000))
    const index = await indexOf(dir, manifest)
    const entries = index.entries()
    expect(entries).toHaveLength(10_000)
    expect(entries.filter((entry) => !reconciles(entry.costBreakdown, entry.costEstimate, entry.tokensTotal)).length).toBe(0)
    expect(manifest.runs).toBe(10_000)
    expect(manifest.byRunner.claude_code + manifest.byRunner.codex + manifest.byRunner.agy).toBe(10_000)
    expect(entries.reduce((sum, entry) => sum + entry.fileFingerprints.length, 0)).toBe(manifest.transcripts)
    const snapshot = index.snapshot()
    expect(snapshot.files.every((file) => file.malformedLineCount === 0)).toBe(true)
  }, 300_000)

  it('spreads tokens like real runs: a median near 0.84M and a long tail', async () => {
    const { dir, manifest } = corpus(teamPlan(400))
    const index = await indexOf(dir, manifest)
    const totals = index
      .entries()
      .map((e) => e.tokensByModel.reduce((sum, t) => sum + t.tokens.inputTokens + t.tokens.outputTokens + t.tokens.cacheReadTokens + t.tokens.cacheWrite5mTokens + t.tokens.cacheWrite1hTokens, 0))
      .sort((a, b) => a - b)
    const p50 = totals[Math.floor(totals.length / 2)] ?? 0
    const p90 = totals[Math.floor(totals.length * 0.9)] ?? 0
    expect(p50).toBeGreaterThan(0.3e6)
    expect(p50).toBeLessThan(2.5e6)
    expect(p90 / p50).toBeGreaterThan(5)
  })

  it('holds nothing real: the fixture scrub rules pass on every file and every path', () => {
    const { dir } = corpus([...specPlan(), ...teamPlan(200)])
    const me = { username: userInfo().username, home: homedir() }
    const host = hostname().toLowerCase()
    const files = filesUnder(dir)
    expect(files.length).toBeGreaterThan(1270)
    for (const file of files) {
      const where = file.slice(dir.length)
      const text = readFileSync(file, 'utf8')
      for (const t of [where, text]) {
        expect(leaksIn(t, me), where).toEqual([])
        expect(reposIn(t), where).toEqual([])
        if (host.length > 2) expect(t.toLowerCase().includes(host), `${where} names this machine`).toBe(false)
      }
      for (const m of text.matchAll(/"cwd":"([^"]*)"/g)) expect(m[1]?.startsWith('/home/dev/projects/')).toBe(true)
    }
  })
})

/** One river-shaped run, assembled in full by the package as the record screen will read it. */
async function assembled(dir: string, manifest: Manifest, r: RiverStats): Promise<RunRecord> {
  const files = nodeFileAccess()
  const slug = `-home-dev-projects-${r.project}`
  const root = manifest.roots.find((x) => x.runner === 'claude_code' && existsSync(join(dir, x.path, slug, `${r.sessionId}.jsonl`)))
  if (root === undefined) throw new Error(`No root holds ${r.shape}`)
  const rootPath = absPath(join(dir, root.path))
  const open = async (rel: string) => {
    const f = await claudeSessionFile(files, rootPath, rel, sourceId('src-river'), instant(0))
    if (f === null) throw new Error(`Not a transcript: ${rel}`)
    return f
  }
  const subDir = join(slug, r.sessionId, 'subagents')
  const subs = await Promise.all(readdirSync(join(dir, root.path, subDir)).filter((n) => n.endsWith('.jsonl')).map((n) => open(join(subDir, n))))
  const cwd = `/home/dev/projects/${r.project}`
  const assembler = await assembleClaudeRun(files, await open(join(slug, `${r.sessionId}.jsonl`)), subs, {
    sourceId: sourceId('src-river'),
    sourceLabel: root.source,
    project: { id: projectId(cwd), name: r.project, repoRoot: absPath(cwd), worktreePaths: [], galaxyCenter: { x: 0, y: 0 }, galaxyRadius: 1 },
    keep: 'full',
  })
  return assembler.finish()
}

describe('the river-shaped runs', () => {
  const rivers = (): { dir: string; manifest: Manifest; short: RiverStats; long: RiverStats } => {
    const { dir, manifest } = corpus(specPlan().filter((r) => r.shape !== undefined))
    const short = manifest.rivers.find((r) => r.shape === 'river-short')
    const long = manifest.rivers.find((r) => r.shape === 'river-long')
    if (short === undefined || long === undefined) throw new Error('Both river runs belong in the spec dataset')
    return { dir, manifest, short, long }
  }

  it('the reader finds the steps, sub-agents, turns, waits and wall time the generator printed', async () => {
    const { dir, manifest, short, long } = rivers()
    expect(short).toMatchObject({ steps: 164, subAgents: 2, blockingSubAgents: 1, waits: 2, turns: 3, wallMs: 72 * 60_000 })
    expect(long.steps).toBeGreaterThan(2300)
    expect(long.steps).toBeLessThan(2700)
    expect(long.subAgents).toBeGreaterThan(170)
    expect(long.subAgents).toBeLessThan(210)
    const index = await indexOf(dir, manifest)
    for (const r of [short, long]) {
      const e = index.entries().find((x) => x.rootFilePath.includes(r.sessionId))
      expect(e, r.shape).toBeDefined()
      expect({ steps: e?.stepCount, subAgents: e?.subAgentCount, turns: e?.turnCount, waits: e?.waitCount, wallMs: Number(e?.wallDuration) }, r.shape).toEqual({
        steps: r.steps,
        subAgents: r.subAgents,
        turns: r.turns,
        waits: r.waits,
        wallMs: r.wallMs,
      })
      expect(e?.title, r.shape).toBe(r.title)
    }
  })

  it('the short run: A blocks the main stream, B runs beside it, two waits and one idle stretch', async () => {
    const { dir, manifest, short } = rivers()
    const record = await assembled(dir, manifest, short)
    const subs = [...record.subAgents].sort((a, b) => Number(a.startedAt) - Number(b.startedAt))
    expect(subs.map((s) => [s.blocking, s.stepCount])).toEqual([
      [true, 61],
      [false, 37],
    ])
    expect(record.waits.map((w) => Number(w.duration))).toEqual([72_000, 24_000])
    expect(record.idleGaps).toHaveLength(1)
    expect(record.idleGaps[0]?.includesWait).toBe(false)
    expect(Number(record.idleGaps[0]?.duration)).toBeGreaterThan(17 * 60_000)
    expect(Number(record.idleGaps[0]?.duration)).toBeLessThan(19 * 60_000)
  })

  it('the long run spans 15 days, and each night collapses into an idle break', async () => {
    const { dir, manifest, long } = rivers()
    const record = await assembled(dir, manifest, long)
    expect(long.wallMs).toBeGreaterThan(15 * 86_400_000)
    expect(record.subAgents.filter((s) => s.blocking)).toHaveLength(long.blockingSubAgents)
    expect(reconciles(record.costBreakdown, record.run.costEstimate, record.run.tokensTotal)).toBe(true)
    const stepCosts = record.steps.reduce((sum, step) => sum + (amountOf(step.costShare) ?? 0), 0)
    const withoutSteps = record.costWithoutSteps
    expect(withoutSteps).toBeDefined()
    expect(stepCosts + (withoutSteps === undefined ? 0 : amountOf(withoutSteps.cost) ?? 0)).toBeCloseTo(amountOf(record.run.costEstimate) ?? NaN, 8)
    const nights = record.idleGaps.filter((g) => Number(g.duration) > 10 * 3_600_000)
    expect(nights).toHaveLength(15)
    expect(nights.every((g) => g.includesWait)).toBe(true)
  })
})
