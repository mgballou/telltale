// `layout`: every project keeps its galaxy center. It starts from the profile the last
// `scan --cold` left, or writes the spec dataset into its scratch profile for a fictional run.
// It reads centers from the snapshot the app saves.
//
//   node scripts/app-check.mjs scan --cold --timeout 300    once, to leave a profile
//   node scripts/app-check.mjs layout --timeout 120
//   node scripts/app-check.mjs layout --spec-dataset --timeout 300    the fictional 1,070-run corpus
//
// 1. After a rescan: per project, its center, its radius and the gap to the nearest hull,
//    written as numbers to `layout.csv` in the output folder. No two hulls overlap.
// 2. A folder of the package's fictional fixture runs is added, a new project: every earlier
//    center is unchanged to the last digit, and the new one is clear of every hull.
// 3. The window reloads, so the reader starts again from the snapshot, and the fixture folder is
//    removed. After a rescan of the remaining sources, existing centers stay put and the removed
//    project's slot is free in the saved layout.
//
// Project ids are your folder paths, so it prints counts and numbers only, never an id.

import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { invokeError, isRecord, marksFrom, seedWarmProfile, sleep, SNAPSHOT } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs', 'claude')
const fixtureRoot = (profile: string): string => join(profile, 'fixture', '.claude', 'projects')

interface Field {
  readonly centers: ReadonlyMap<string, { readonly x: number; readonly y: number }>
  readonly runs: ReadonlyMap<string, number>
  readonly mtimeMs: number
}

type Center = { readonly x: number; readonly y: number }

function assertSameCenters(expected: ReadonlyMap<string, Center>, actual: ReadonlyMap<string, Center>, label: string): void {
  if (actual.size !== expected.size) throw new Error(`${label}: ${String(expected.size)} live centers expected, ${String(actual.size)} found`)
  for (const [id, center] of expected) {
    const now = actual.get(id)
    if (now?.x !== center.x || now.y !== center.y) throw new Error(`${label}: a live center moved`)
  }
}

async function liveCenters(ctx: CheckContext): Promise<Map<string, Center>> {
  await ctx.page.evaluate("window.location.hash = '#/readouts'")
  await ctx.page.getByTestId('index-readout').waitFor({ timeout: 20_000 })
  await ctx.page.getByTestId('index-range').fill('all')
  await ctx.page.getByTestId('index-hidden').fill('')
  await ctx.page.getByTestId('index-brush').fill('')
  await ctx.page.getByTestId('index-zone').fill('')
  await ctx.page.getByTestId('index-times').fill('1')
  const from = (await marksFrom(ctx, 'runs:index-reply', 0)).length
  await ctx.page.getByTestId('index-run').click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const replies = await marksFrom(ctx, 'runs:index-reply', from)
    const reply = replies.find((mark) => mark.detail['ok'] === true && Array.isArray(mark.detail['centers']))
    if (reply !== undefined) {
      const centers = new Map<string, Center>()
      for (const row of reply.detail['centers'] as unknown[]) {
        if (!isRecord(row) || typeof row['id'] !== 'string' || typeof row['x'] !== 'number' || typeof row['y'] !== 'number') {
          throw new Error('getIndexView returned an invalid live center')
        }
        centers.set(row['id'], { x: row['x'], y: row['y'] })
      }
      return centers
    }
    if (Date.now() > deadline) throw new Error('getIndexView did not return live centers')
    await sleep(100)
  }
}

function fieldOf(profile: string): Field | null {
  const file = join(profile, 'data', SNAPSHOT)
  if (!existsSync(file)) return null
  const mtimeMs = statSync(file).mtimeMs
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isRecord(raw) || !Array.isArray(raw['layout']) || !Array.isArray(raw['entries'])) return null
  const centers = new Map<string, { x: number; y: number }>()
  for (const row of raw['layout'] as unknown[]) {
    if (isRecord(row) && typeof row['projectId'] === 'string' && typeof row['x'] === 'number' && typeof row['y'] === 'number') {
      centers.set(row['projectId'], { x: row['x'], y: row['y'] })
    }
  }
  const runs = new Map<string, number>()
  for (const e of raw['entries'] as unknown[]) {
    if (isRecord(e) && typeof e['projectId'] === 'string') runs.set(e['projectId'], (runs.get(e['projectId']) ?? 0) + 1)
  }
  return { centers, runs, mtimeMs }
}

/** The id the app gave the fixture folder, from the profile's saved source list. */
function fixtureSourceId(profile: string): string {
  const raw: unknown = JSON.parse(readFileSync(join(profile, 'config', 'sources.json'), 'utf8'))
  const sources = isRecord(raw) && Array.isArray(raw['sources']) ? (raw['sources'] as unknown[]) : []
  const root = fixtureRoot(profile).toLowerCase()
  for (const s of sources) {
    if (isRecord(s) && typeof s['id'] === 'string' && typeof s['rootPath'] === 'string' && s['rootPath'].toLowerCase().replace(/[\\/]+$/, '') === root) return s['id']
  }
  throw new Error('The saved source list has no fixture folder')
}

const radius = (runs: number): number => 9.5 * Math.sqrt(runs)

/** Per project with runs: the gap from its hull to the nearest other hull. */
function gaps(field: Field): { readonly id: string; readonly x: number; readonly y: number; readonly r: number; readonly gap: number }[] {
  const live = [...field.centers].filter(([id]) => (field.runs.get(id) ?? 0) > 0)
  return live.map(([id, c]) => {
    const r = radius(field.runs.get(id) ?? 0)
    let gap = Number.POSITIVE_INFINITY
    for (const [other, o] of live) {
      if (other === id) continue
      gap = Math.min(gap, Math.hypot(c.x - o.x, c.y - o.y) - r - radius(field.runs.get(other) ?? 0))
    }
    return { id, x: c.x, y: c.y, r, gap }
  })
}

/** Clicks Rescan all on Sources and waits for a snapshot newer than `after` that `ready` accepts. */
async function rescanAndRead(ctx: CheckContext, after: number, ready: (f: Field) => boolean): Promise<Field> {
  await ctx.page.evaluate("window.location.hash = '#/sources'")
  await ctx.page.getByRole('button', { name: 'Rescan all' }).click({ timeout: 20_000 })
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const field = fieldOf(ctx.profile)
    if (field !== null && field.mtimeMs > after && ready(field)) return field
    if (Date.now() > deadline) throw new Error('No saved snapshot with a layout came after the rescan')
    await sleep(500)
  }
}

/** Wait for the full rescan's completion event, which the reader emits after saving. */
export async function rescanAfterRemoval(ctx: CheckContext): Promise<Field> {
  const event = 'runs:reader-event'
  const from = (await marksFrom(ctx, event, 0)).length
  await ctx.page.getByTestId('rescan-full').click({ timeout: 20_000 })
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, event, from)
    const started = marks.find(({ detail }) => detail['kind'] === 'scan-started' && detail['mode'] === 'full')
    const finished = started === undefined ? undefined : marks.find(({ detail }) =>
      detail['kind'] === 'scan-finished' && detail['scanId'] === started.detail['scanId'])
    if (finished !== undefined) {
      if (finished.detail['outcome'] !== 'done') throw new Error('The full rescan after fixture removal did not succeed')
      const field = fieldOf(ctx.profile)
      if (field === null) throw new Error('No saved layout after the full rescan')
      return field
    }
    if (Date.now() > deadline) throw new Error('The full rescan after fixture removal did not finish')
    await sleep(250)
  }
}

async function openPage(ctx: CheckContext): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ctx.page.waitForLoadState('load')
      await ctx.page.evaluate("window.location.hash = '#/sources'")
      await ctx.page.getByRole('button', { name: 'Rescan all' }).waitFor({ timeout: 10_000 })
      return
    } catch (thrown) {
      if (attempt >= 5) throw thrown
      await sleep(1000)
    }
  }
}

export default defineCheck({
  description: 'Every project keeps its galaxy center through a rescan, a new project and a reload; --spec-dataset uses fictional runs.',
  flags: ['--spec-dataset'],
  prepare(profile, args) {
    if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, args)
    else seedWarmProfile(profile, ['--warm'])
    cpSync(FIXTURES, fixtureRoot(profile), { recursive: true })
  },
  async run(ctx) {
    await ctx.step('Git is on the PATH', () => ctx.barePath
      ? Promise.reject(new Error('Run without --bare-path: the app frees no slot while Git cannot answer for a folder'))
      : Promise.resolve())
    let postAddLiveCenters: Map<string, Center> | undefined
    await ctx.step('the app is up on Sources', () => openPage(ctx))
    // Let the launch rescan end, so the click below starts a scan of its own.
    await sleep(8000)

    const first = await ctx.step('a rescan saves a layout for every project', () =>
      rescanAndRead(ctx, 0, (f) => [...f.runs.keys()].every((id) => f.centers.has(id))),
    )
    const rows = gaps(first)
    writeFileSync(
      join(ctx.outDir, 'layout.csv'),
      ['n,x,y,radius,nearest_gap', ...rows.map((r, i) => `${String(i + 1)},${String(r.x)},${String(r.y)},${r.r.toFixed(2)},${r.gap.toFixed(2)}`)].join('\n'),
    )
    const least = Math.min(...rows.map((r) => r.gap))
    ctx.info('projects with runs', String(rows.length))
    ctx.info('layout slots', String(first.centers.size))
    ctx.info('nearest gap between two hulls', `${least.toFixed(2)} world units`)
    ctx.info('largest radius', `${Math.max(...rows.map((r) => r.r)).toFixed(1)} world units`)
    await ctx.step('no two hulls overlap', () => {
      if (!(least > 0)) throw new Error(`${String(rows.filter((r) => r.gap <= 0).length)} hulls touch or overlap another`)
      return Promise.resolve()
    })
    await ctx.screenshot('layout-sources')

    const added = await ctx.step('a new project from a fixture folder lands clear, and no center moves', async () => {
      const refused = await invokeError(ctx, 'add_source_folder', { path: fixtureRoot(ctx.profile), runner: 'claude_code' })
      if (refused !== null) throw new Error(`add_source_folder refused the fixture folder: ${refused}`)
      const field = await rescanAndRead(ctx, first.mtimeMs, (f) => f.centers.size > first.centers.size)
      for (const [id, c] of first.centers) {
        const now = field.centers.get(id)
        if (now?.x !== c.x || now.y !== c.y) throw new Error('A center moved when a project was added')
      }
      const fresh = [...field.centers.keys()].filter((id) => !first.centers.has(id))
      const all = gaps(field)
      for (const id of fresh) {
        const gap = all.find((r) => r.id === id)?.gap ?? Number.NaN
        if (!(gap > 0)) throw new Error(`The new project's hull is ${gap.toFixed(2)} from the nearest`)
        ctx.info('new project: gap to the nearest hull', `${gap.toFixed(2)} world units`)
      }
      const live = await liveCenters(ctx)
      assertSameCenters(field.centers, live, 'after adding the fixture project')
      postAddLiveCenters = live
      ctx.info('new projects', String(fresh.length))
      return field
    })

    await ctx.step('after a reload, removing the fixture and rescanning releases its slot', async () => {
      const reloadedAt = Date.now()
      const deadline = reloadedAt + ctx.timeoutSeconds * 1000
      await ctx.page.evaluate("window.location.hash = '#/readouts'")
      await ctx.page.reload({ timeout: 30_000 })
      await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
      let scanEvents = await marksFrom(ctx, 'runs:reader-event', 0)
      while (!scanEvents.some((mark) => mark.detail['kind'] === 'scan-finished')) {
        if (Date.now() > deadline) throw new Error('The reader did not finish its launch rescan after the reload')
        await sleep(250)
        scanEvents = await marksFrom(ctx, 'runs:reader-event', 0)
      }
      ctx.timing('reload to the launch rescan finishing', Date.now() - reloadedAt)
      if (postAddLiveCenters === undefined) throw new Error('No live centers were captured after adding the fixture project')
      const afterReloadLiveCenters = await liveCenters(ctx)
      assertSameCenters(postAddLiveCenters, afterReloadLiveCenters, 'after the reload launch scan')
      const fixtureProject = [...postAddLiveCenters.keys()].find((pid) => !first.centers.has(pid))
      if (fixtureProject === undefined) throw new Error('No added fixture project was present in the live centers')
      const fixtureCenter = afterReloadLiveCenters.get(fixtureProject)
      if (fixtureCenter === undefined) throw new Error('The fixture project has no live center after reload')
      const shifted = new Map(afterReloadLiveCenters)
      shifted.set(fixtureProject, { x: fixtureCenter.x + 1, y: fixtureCenter.y })
      let shiftRejected = false
      try {
        assertSameCenters(postAddLiveCenters, shifted, 'fixture-only live-center shift')
      } catch {
        shiftRejected = true
      }
      if (!shiftRejected) throw new Error('The live-center comparison accepted a fixture-only shift')
      ctx.info('live-center shift negative control', 'a fixture-only shift was rejected; the saved snapshot was untouched')

      // Removal drops the fixture runs. The next full round checks the remaining sources
      // before the app can release the fixture's slot.
      const id = fixtureSourceId(ctx.profile)
      await ctx.page.evaluate("window.location.hash = '#/readouts'")
      await ctx.page.getByTestId('sources-id').fill(id)
      // The reload's launch rescan refuses a remove until it ends: try again until it takes.
      for (;;) {
        await ctx.page.getByTestId('sources-remove').click()
        await sleep(300)
        const said = await ctx.page.getByTestId('sources-readout').innerText()
        if (!said.includes('scan-running')) break
        if (Date.now() > deadline) throw new Error('The launch rescan after the reload never ended')
        await sleep(1000)
      }
      ctx.timing('reload to the launch rescan letting a remove through', Date.now() - reloadedAt)
      const launchFinish = scanEvents.find((mark) => mark.detail['kind'] === 'scan-finished')
      if (launchFinish !== undefined) {
        ctx.info('launch rescan after the reload', `${String(launchFinish.detail['outcome'])} in ${(Number(launchFinish.detail['elapsed']) / 1000).toFixed(1)} s`)
      }
      for (const m of await marksFrom(ctx, 'runs:reader-note', 0)) {
        if (m.detail['kind'] !== 'wsl-scanned') continue
        const d = m.detail
        ctx.info('WSL reader after the reload', `${String(d['outcome'])}: ${String(d['ms'])} ms in all, ${String(d['scanMs'])} ms scanning, ${String(d['filesRead'])} files read`)
      }
      let removed = fieldOf(ctx.profile)
      while (removed === null || removed.mtimeMs <= added.mtimeMs || removed.runs.size === added.runs.size) {
        if (Date.now() > deadline) throw new Error('No snapshot was saved after the fixture source was removed')
        await sleep(500)
        removed = fieldOf(ctx.profile)
      }
      const field = await rescanAfterRemoval(ctx)
      const fixtureProjects = [...added.centers.keys()].filter((pid) => !first.centers.has(pid))
      if (field.centers.size !== first.centers.size) throw new Error(`${String(first.centers.size)} retained slots expected, ${String(field.centers.size)} after`)
      for (const [pid, c] of first.centers) {
        const now = field.centers.get(pid)
        if (now?.x !== c.x || now.y !== c.y) throw new Error('A center moved after fixture removal')
      }
      if (fixtureProjects.some((pid) => field.centers.has(pid))) throw new Error('A removed fixture project kept its layout slot')
      assertSameCenters(new Map([...first.centers].filter(([pid]) => first.runs.has(pid))), await liveCenters(ctx), 'after removing the fixture and rescanning')
      ctx.info('slots compared after the reload', `${String(field.centers.size)} retained; ${String(fixtureProjects.length)} removed-project slots released`)
    })
  },
})
