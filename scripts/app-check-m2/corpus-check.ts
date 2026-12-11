// `corpus`: the app's first scan of a fictional corpus finds every run the generator
// wrote. The profile holds only the corpus, on the Windows disk, so the in-app reader reads it.
//
//   node scripts/app-check.mjs corpus --timeout 300                  10,000 runs, a team's year
//   node scripts/app-check.mjs corpus --spec-dataset --timeout 120   the 1,070-run spec dataset
//
// Before launch it writes the corpus into the scratch profile (`corpus\`) and a source list
// naming its folders, one per machine label and runner. The launch scan is then a first scan
// over an empty index. It checks the saved index against the generator's `corpus.json`: runs
// in all and by label and runner, projects, transcripts, and, with `--spec-dataset`, the
// dataset's counts by project and model. Then the layout: one slot a project, no hulls overlap.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { isRecord, mb, num, openReadouts, reportScan, SNAPSHOT, SOURCES_CONFIG, str, Stream, watchMemory } from '../app-check-m1/scan.ts'
import type { Manifest } from './corpus.ts'
import { MANIFEST, SPEC_DATASET, specPlan, teamPlan, writeCorpus } from './corpus.ts'

const TEAM_RUNS = 10_000
const corpusDir = (profile: string): string => join(profile, 'corpus')

/** Writes the corpus into the scratch profile and a source list naming only its folders. */
export function prepareCorpusProfile(profile: string, args: readonly string[]): void {
  const out = corpusDir(profile)
  const manifest = writeCorpus(out, args.includes('--spec-dataset') ? specPlan() : teamPlan(TEAM_RUNS))
  const now = Date.now()
  const sources = manifest.roots.map((r, i) => ({
    // The app works each id out again from the folder; this one is never read.
    id: `src-corpus-${String(i)}`,
    rootPath: join(out, r.path),
    runner: r.runner,
    label: r.source,
    host: { kind: 'windows' },
    addedAt: now,
    lastScannedAt: null,
  }))
  mkdirSync(join(profile, 'config'), { recursive: true })
  writeFileSync(join(profile, 'config', SOURCES_CONFIG), `${JSON.stringify({ format: 1, sources }, null, 2)}\n`)
}

const count = (xs: readonly string[]): Map<string, number> => {
  const out = new Map<string, number>()
  for (const x of xs) out.set(x, (out.get(x) ?? 0) + 1)
  return out
}

function sameCounts(what: string, want: ReadonlyMap<string, number>, got: ReadonlyMap<string, number>): void {
  const keys = [...new Set([...want.keys(), ...got.keys()])].sort()
  const off = keys.filter((k) => (want.get(k) ?? 0) !== (got.get(k) ?? 0))
  if (off.length > 0) {
    throw new Error(`${what}: ${off.map((k) => `${k} wrote ${String(want.get(k) ?? 0)}, indexed ${String(got.get(k) ?? 0)}`).join('; ')}`)
  }
}

const radius = (runs: number): number => 9.5 * Math.sqrt(runs)

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  const manifest = JSON.parse(readFileSync(join(corpusDir(ctx.profile), MANIFEST), 'utf8')) as Manifest
  ctx.info('corpus written', `${String(manifest.runs)} runs, ${String(manifest.projects)} projects, ${String(manifest.files)} files, ${String(manifest.subAgents)} sub-agents, ${mb(manifest.bytes)}`)

  // The launch scan starts before the readouts route mounts, and only the mounted readout marks
  // reader events. With a saved source list it starts at once, during the page load, so open
  // the readouts first and reload there: the route mounts with the page and sees it start.
  await openReadouts(ctx, 'scan-readout')
  const memory = watchMemory(ctx.pid)
  const reloadedAt = Date.now()
  await ctx.step('start the reader again on the readouts route', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
  })
  const stream = new Stream(ctx)
  const started = await ctx.step('a first scan over an empty index starts', async () => {
    const loaded = await stream.until('snapshot-loaded', () => stream.note('snapshot-loaded'))
    if (loaded.detail['state'] !== 'none') throw new Error(`The reader loaded a snapshot (${str(loaded.detail['state'])}) from a fresh profile`)
    const mark = await stream.until('scan-started', () => stream.of('scan-started')[0])
    const ids = Array.isArray(mark.detail['sourceIds']) ? mark.detail['sourceIds'].length : 0
    if (ids !== manifest.roots.length) throw new Error(`The scan covers ${String(ids)} sources; the corpus has ${String(manifest.roots.length)}`)
    return mark
  })
  const startIndex = stream.events.indexOf(started)
  await ctx.step('the scan finishes', async () => {
    const finished = await stream.until('scan-finished', () => stream.of('scan-finished', startIndex)[0])
    if (finished.detail['outcome'] !== 'done') throw new Error(`The scan ended ${str(finished.detail['outcome'])}: ${JSON.stringify(finished.detail['error'] ?? null)}`)
  })
  ctx.timing('first scan: reader start to scan-finished (wall)', Date.now() - reloadedAt)
  reportScan(ctx, stream, startIndex, 'first scan')

  await ctx.step('the snapshot is saved', async () => {
    await stream.until('snapshot-saved', () => stream.note('snapshot-saved') ?? stream.note('snapshot-failed'))
    const saved = stream.note('snapshot-saved')
    if (saved === undefined) throw new Error('The snapshot was not saved')
    ctx.info('snapshot saved', `${mb(num(saved.detail['bytes']))}, ${String(num(saved.detail['runs']))} runs`)
    ctx.timing('snapshot write (worker to disk)', num(saved.detail['ms']))
  })
  const peak = memory.stop()
  ctx.info('peak memory', `${mb(peak.sampledPeak)} largest sampled working set over ${String(peak.processes)} processes`)

  const raw: unknown = JSON.parse(readFileSync(join(ctx.profile, 'data', SNAPSHOT), 'utf8'))
  const entries = isRecord(raw) && Array.isArray(raw['entries']) ? (raw['entries'] as unknown[]).filter(isRecord) : []
  const layout = isRecord(raw) && Array.isArray(raw['layout']) ? (raw['layout'] as unknown[]).filter(isRecord) : []

  await ctx.step('the index holds every run the generator wrote, by label, runner and project', () => {
    if (entries.length !== manifest.runs) throw new Error(`The generator wrote ${String(manifest.runs)} runs; the index holds ${String(entries.length)}`)
    const byLabel = new Map<string, number>()
    const byRunner = new Map<string, number>()
    for (const r of manifest.roots) {
      byLabel.set(r.source, (byLabel.get(r.source) ?? 0) + r.runs)
      byRunner.set(r.runner, (byRunner.get(r.runner) ?? 0) + r.runs)
    }
    sameCounts('runs by source label', byLabel, count(entries.map((e) => str(e['sourceLabel']))))
    sameCounts('runs by runner', byRunner, count(entries.map((e) => str(e['runner']))))
    const projects = new Set(entries.map((e) => str(e['projectId']))).size
    if (projects !== manifest.projects) throw new Error(`The generator wrote ${String(manifest.projects)} projects; the index holds ${String(projects)}`)
    // The reader counts the sub-agents a run starts, which its fixture fixes whether or not the
    // corpus wrote their transcripts; so compare transcripts tracked, and only report the count.
    const tracked = entries.reduce((sum, e) => sum + (Array.isArray(e['fileFingerprints']) ? e['fileFingerprints'].length : 0), 0)
    if (tracked !== manifest.transcripts) throw new Error(`The generator wrote ${String(manifest.transcripts)} transcripts; the index tracks ${String(tracked)}`)
    const subAgents = entries.reduce((sum, e) => sum + num(e['subAgentCount']), 0)
    ctx.info(
      'indexed',
      `${String(entries.length)} runs, ${String(projects)} projects, ${String(byLabel.size)} labels, ${String(tracked)} transcripts ` +
        `(${String(manifest.subAgents)} sub-agent transcripts); runs start ${String(subAgents)} sub-agents`,
    )
    if (spec) {
      sameCounts('runs by project', new Map(Object.entries(SPEC_DATASET.projects)), count(entries.map((e) => str(e['projectName']))))
      sameCounts('runs by model', new Map(Object.entries(SPEC_DATASET.models)), count(entries.map((e) => str(e['primaryModel']))))
      sameCounts('runs by source', new Map(Object.entries(SPEC_DATASET.sources)), count(entries.map((e) => str(e['sourceLabel']))))
      ctx.info('spec dataset', 'every project, model and source count matches the dataset')
    }
    return Promise.resolve()
  })

  await ctx.step('every project has one slot and no two hulls overlap', () => {
    const runs = count(entries.map((e) => str(e['projectId'])))
    const centers = layout.map((row) => ({ id: str(row['projectId']), x: num(row['x']), y: num(row['y']) }))
    if (centers.length !== runs.size || centers.some((c) => !runs.has(c.id))) throw new Error(`${String(runs.size)} projects, ${String(centers.length)} layout slots`)
    let nearest = Number.POSITIVE_INFINITY
    let widest = 0
    for (const [i, a] of centers.entries()) {
      const ra = radius(runs.get(a.id) ?? 0)
      widest = Math.max(widest, Math.hypot(a.x, a.y) + ra)
      for (const b of centers.slice(i + 1)) nearest = Math.min(nearest, Math.hypot(a.x - b.x, a.y - b.y) - ra - radius(runs.get(b.id) ?? 0))
    }
    if (nearest < 0) throw new Error(`Two hulls overlap by ${(-nearest).toFixed(2)} world units`)
    ctx.info('layout', `${String(centers.length)} slots; nearest gap between hulls ${nearest.toFixed(2)}; field reaches ${widest.toFixed(0)} world units from the origin`)
    return Promise.resolve()
  })

  await ctx.step('screenshot', async () => {
    await ctx.page.evaluate("window.location.hash = '#/sources'")
    await ctx.page.waitForTimeout(1500)
    await ctx.screenshot(spec ? 'corpus-spec-sources' : 'corpus-sources')
  })
}

export default defineCheck({
  description: 'A first scan of a fictional corpus written into the profile finds every run: 10,000 runs, or the spec dataset with --spec-dataset.',
  flags: ['--spec-dataset'],
  prepare: prepareCorpusProfile,
  run,
})
