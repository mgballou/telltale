// `sources-api`: the reader's sources in the built app, on a fresh profile and your
// real logs.
//
//   node scripts/app-check.mjs sources-api
//
// 1. The fresh profile starts with your three WSL defaults. Once the launch scan ends, each
//    is listed with its file count, size, date range, last scan, status and label, and
//    `sourceLabelCount` counts the distinct labels. `config/sources.json` holds the three.
// 2. Adding the package's fictional Codex fixture folder scans it. Adding it again gives
//    `source-exists`; a folder inside it gives `source-overlaps`.
// 3. A relabel changes the label on every run of that source in the saved index, and an
//    `index-changed` follows. After a reload, which starts the reader again over the same
//    profile (a launch in all but the process), the label is still there.
// 4. Removing the fixture source drops its runs from the index and leaves its folder as it was.
//
// The focus rule is a unit test with an injected clock in
// `apps/runs/test/sources.test.ts`; the `focus` check runs it once with a real wait.
//
// Registered by `scripts/app-check/checks/sources-api.ts`. Runs under Windows Node next to
// the app. It drives the calls through the sources readout's inputs and buttons, and reads
// the answers from `performance.mark('runs:sources-view' | 'runs:sources-reply' |
// 'runs:reader-event')`, which the readouts set. It prints counts, sizes, dates and
// timings, never a path below a root of yours.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { openReadouts } from './scan.ts'

type Loose = Record<string, unknown>

interface Mark {
  readonly at: number
  readonly detail: Loose
}

interface ViewSource {
  readonly id: string
  readonly label: string
  readonly runner: string
  readonly rootPath: string
  readonly fileCount: number
  readonly totalBytes: number
  readonly minStartedAt: number | null
  readonly maxEndedAt: number | null
  readonly lastScannedAt: number | null
  readonly status: string
}

interface View {
  readonly sourceLabelCount: number
  readonly sources: readonly ViewSource[]
}

const isRecord = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function viewOf(detail: Loose): View {
  const raw = Array.isArray(detail['sources']) ? (detail['sources'] as unknown[]) : []
  return {
    sourceLabelCount: num(detail['sourceLabelCount']),
    sources: raw.filter(isRecord).map((s) => ({
      id: str(s['id']),
      label: str(s['label']),
      runner: str(s['runner']),
      rootPath: str(s['rootPath']),
      fileCount: num(s['fileCount']),
      totalBytes: num(s['totalBytes']),
      minStartedAt: numOrNull(s['minStartedAt']),
      maxEndedAt: numOrNull(s['maxEndedAt']),
      lastScannedAt: numOrNull(s['lastScannedAt']),
      status: str(s['status']),
    })),
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const mb = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`
const dayOf = (ms: number | null): string => (ms === null ? 'none' : new Date(ms).toISOString().slice(0, 10))

/** Where this file sits: `\\wsl.localhost\<distro>\<repo>\scripts\app-check-m1\sources-api.ts`. */
function repoOnShare(): { readonly distro: string; readonly repo: string } {
  const here = fileURLToPath(import.meta.url)
  const match = /^(\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)\\.*)\\scripts\\app-check-m1\\sources-api\.ts$/i.exec(here)
  if (match?.[1] === undefined || match[2] === undefined) throw new Error(`This check must run from the WSL share; it is at ${here}`)
  return { repo: match[1], distro: match[2] }
}

/** The page's marks named `name`, from index `from` on. The page code is a string: no DOM types here. */
async function marks(ctx: CheckContext, name: string, from = 0): Promise<Mark[]> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const raw: unknown = await ctx.page.evaluate(
        `performance.getEntriesByName(${JSON.stringify(name)}).slice(${String(from)}).map((e) => ({ at: e.startTime, detail: e.detail }))`,
      )
      if (!Array.isArray(raw)) return []
      return raw.flatMap((m: unknown) => (isRecord(m) && isRecord(m['detail']) ? [{ at: num(m['at']), detail: m['detail'] }] : []))
    } catch (thrown) {
      // Asked while the page reloads: ask again once it is back.
      if (!(thrown instanceof Error) || !/context was destroyed|navigat/i.test(thrown.message) || attempt >= 5) throw thrown
      await sleep(250)
    }
  }
}

/** Polls `find` until it returns something, failing after `seconds` with `what`. */
async function until<T>(what: string, seconds: number, find: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const found = await find()
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`Gave up after ${String(seconds)} s waiting for ${what}`)
    await sleep(200)
  }
}

/** The newest view the readout fetched, from mark `from` on, that `ok` accepts. */
function nextView(ctx: CheckContext, what: string, seconds: number, ok: (v: View) => boolean, from = 0): Promise<View> {
  return until(what, seconds, async () => {
    const views = (await marks(ctx, 'runs:sources-view', from)).map((m) => viewOf(m.detail))
    return views.reverse().find(ok)
  })
}

async function type(ctx: CheckContext, testId: string, value: string): Promise<void> {
  await ctx.page.getByTestId(testId).fill(value)
}

/** Clicks a readout button and returns the reply it marked: `{ ok, value }` or `{ ok: false, error }`. */
async function call(ctx: CheckContext, button: string, name: string, seconds: number): Promise<Loose> {
  const from = (await marks(ctx, 'runs:sources-reply')).length
  await ctx.page.getByTestId(button).click()
  const mark = await until(`the ${name} reply`, seconds, async () =>
    (await marks(ctx, 'runs:sources-reply', from)).find((m) => m.detail['call'] === name),
  )
  const reply = mark.detail['reply']
  if (!isRecord(reply)) throw new Error(`${name} marked no reply`)
  return reply
}

const errorKind = (reply: Loose): string => (isRecord(reply['error']) ? str(reply['error']['kind']) : '')

/** The saved index's entries, as Rust last wrote them into the profile. */
function savedEntries(profile: string): readonly Loose[] {
  const file = join(profile, 'data', 'scan-index.json')
  if (!existsSync(file)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return isRecord(parsed) && Array.isArray(parsed['entries']) ? (parsed['entries'] as unknown[]).filter(isRecord) : []
  } catch {
    return [] // caught mid-rename; the next poll reads it whole
  }
}

const eventsOf = async (ctx: CheckContext, kind: string, from: number): Promise<Mark[]> =>
  (await marks(ctx, 'runs:reader-event', from)).filter((m) => m.detail['kind'] === kind)

const FIXTURE_LABEL = 'fixture-export'
const RENAMED = 'fixture-renamed'
/** Your first full scan reads several GB over the share. */
const LAUNCH_SCAN_SECONDS = 900

export default defineCheck({
  description: 'Sources on a fresh profile: the three WSL defaults listed, add a fixture folder, source-exists and source-overlaps, relabel across a reload, remove.',
  async run(ctx) {
    const wait = Math.max(ctx.timeoutSeconds, 30)
    const { repo, distro } = repoOnShare()
    const fixture = `${repo}\\packages\\agent-logs\\fixtures\\runs\\codex`
    // The readout is on the readouts route, not the Sources screen; a reload keeps it.
    // The first page may still be loading, so wait for it and try again (`openReadouts`).
    await openReadouts(ctx, 'sources-readout')

    const launch = await ctx.step('the launch scan of the three defaults finishes', async () => {
      const started = Date.now()
      const view = await nextView(ctx, 'a view with every default scanned', LAUNCH_SCAN_SECONDS, (v) =>
        v.sources.length > 0 && v.sources.every((s) => s.lastScannedAt !== null && s.status !== 'scanning'),
      )
      const finished = (await eventsOf(ctx, 'scan-finished', 0)).at(-1)
      if (finished !== undefined) {
        ctx.info('launch scan', `${str(finished.detail['outcome'])}, ${(num(finished.detail['elapsed']) / 1000).toFixed(1)} s in the reader`)
      }
      ctx.timing('launch to every default scanned (check side)', Date.now() - started)
      return view
    })

    await ctx.step('lists your three defaults with counts, dates, last scan, status and label', () => {
      const runners = launch.sources.map((s) => s.runner).sort()
      if (JSON.stringify(runners) !== JSON.stringify(['agy', 'claude_code', 'codex'])) {
        throw new Error(`The fresh profile has ${String(launch.sources.length)} sources: ${runners.join(', ')}`)
      }
      const share = new RegExp(`^\\\\\\\\wsl\\.localhost\\\\${distro}\\\\`, 'i')
      const machine = (process.env['COMPUTERNAME'] ?? '').trim()
      for (const s of launch.sources) {
        if (!share.test(s.rootPath)) throw new Error(`The ${s.runner} default is not on the ${distro} share`)
        if (s.fileCount === 0 || s.totalBytes === 0) throw new Error(`The ${s.runner} default lists no files`)
        if (s.lastScannedAt === null) throw new Error(`The ${s.runner} default has no last scan`)
        if (s.label === '') throw new Error(`The ${s.runner} default has no label`)
        const label = s.label === machine ? 'the machine name' : `"${s.label}"`
        ctx.info(
          `${s.runner}`,
          `${String(s.fileCount)} files, ${mb(s.totalBytes)}, ${dayOf(s.minStartedAt)} to ${dayOf(s.maxEndedAt)}, last scan ${new Date(s.lastScannedAt).toISOString().slice(11, 19)} UTC, status ${s.status}, label ${label}`,
        )
      }
      const distinct = new Set(launch.sources.map((s) => s.label)).size
      if (launch.sourceLabelCount !== distinct) {
        throw new Error(`sourceLabelCount is ${String(launch.sourceLabelCount)}; the sources carry ${String(distinct)} labels`)
      }
      ctx.info('sourceLabelCount', `${String(launch.sourceLabelCount)} (distinct labels: ${String(distinct)})`)
      return Promise.resolve()
    })

    await ctx.step('the profile saved the three in config/sources.json', () => {
      const parsed: unknown = JSON.parse(readFileSync(join(ctx.profile, 'config', 'sources.json'), 'utf8'))
      const saved = isRecord(parsed) && Array.isArray(parsed['sources']) ? parsed['sources'].length : -1
      if (saved !== 3) throw new Error(`sources.json holds ${String(saved)} sources`)
      ctx.info('sources.json', '3 sources saved')
      return Promise.resolve()
    })

    const fixtureFiles = readdirSync(fixture, { recursive: true }).length
    const fixtureId = await ctx.step('adding the fixture folder scans it', async () => {
      const from = (await marks(ctx, 'runs:reader-event')).length
      await type(ctx, 'sources-path', fixture)
      await type(ctx, 'sources-label', FIXTURE_LABEL)
      const started = Date.now()
      const reply = await call(ctx, 'sources-add', 'addSource', wait)
      ctx.timing('addSource reply (click to mark)', Date.now() - started)
      if (reply['ok'] !== true || !isRecord(reply['value'])) throw new Error(`addSource failed: ${JSON.stringify(reply['error'])}`)
      const source = isRecord(reply['value']['source']) ? reply['value']['source'] : {}
      const id = str(source['id'])
      if (str(source['runner']) !== 'mixed') throw new Error(`The fixture source's runner is ${str(source['runner'])}`)
      const done = await until('the fixture scan to finish', wait, async () => (await eventsOf(ctx, 'scan-finished', from)).at(0))
      if (done.detail['outcome'] !== 'done') throw new Error(`The fixture scan ended ${str(done.detail['outcome'])}`)
      const view = await nextView(ctx, 'the fixture source scanned', wait, (v) =>
        v.sources.some((s) => s.id === id && s.lastScannedAt !== null && s.fileCount > 0),
      )
      const row = view.sources.find((s) => s.id === id)
      ctx.info('fixture source', `${String(row?.fileCount ?? 0)} files, ${String(row?.totalBytes ?? 0)} bytes, label ${row?.label ?? ''}, status ${row?.status ?? ''}`)
      ctx.info('sourceLabelCount', String(view.sourceLabelCount))
      const runs = await until('the fixture runs in the saved index', wait, () => {
        const n = savedEntries(ctx.profile).filter((e) => e['sourceId'] === id).length
        return Promise.resolve(n > 0 ? n : undefined)
      })
      ctx.info('fixture runs in the saved index', String(runs))
      return id
    })

    await ctx.step('the same folder again is source-exists; a folder inside it is source-overlaps', async () => {
      await type(ctx, 'sources-path', `${fixture}\\`)
      const again = await call(ctx, 'sources-add', 'addSource', wait)
      if (errorKind(again) !== 'source-exists') throw new Error(`Adding the folder again gave ${JSON.stringify(again)}`)
      await type(ctx, 'sources-path', `${fixture}\\2026`)
      const inner = await call(ctx, 'sources-add', 'addSource', wait)
      if (errorKind(inner) !== 'source-overlaps') throw new Error(`Adding a folder inside it gave ${JSON.stringify(inner)}`)
      ctx.info('errors', 'source-exists, source-overlaps')
    })

    await ctx.step('a relabel changes every run of the source, then index-changed', async () => {
      const from = (await marks(ctx, 'runs:reader-event')).length
      await type(ctx, 'sources-id', fixtureId)
      await type(ctx, 'sources-label', RENAMED)
      const started = Date.now()
      const reply = await call(ctx, 'sources-relabel', 'relabelSource', wait)
      ctx.timing('relabelSource reply (click to mark)', Date.now() - started)
      if (reply['ok'] !== true || !isRecord(reply['value']) || reply['value']['label'] !== RENAMED) {
        throw new Error(`relabelSource gave ${JSON.stringify(reply)}`)
      }
      const changed = await until('index-changed after the relabel', wait, async () => (await eventsOf(ctx, 'index-changed', from)).at(0))
      const runIds = changed.detail['runIds']
      ctx.info('index-changed', Array.isArray(runIds) ? `${String(runIds.length)} runs` : str(runIds))
      const labels = await until('the saved index to carry the new label', wait, () => {
        const mine = savedEntries(ctx.profile).filter((e) => e['sourceId'] === fixtureId)
        return Promise.resolve(mine.length > 0 && mine.every((e) => e['sourceLabel'] === RENAMED) ? mine.length : undefined)
      })
      ctx.info('saved runs with the new label', String(labels))
    })

    await ctx.step('the label survives a reload of the reader', async () => {
      await ctx.page.reload()
      await ctx.page.getByTestId('sources-readout').waitFor()
      const view = await nextView(ctx, 'the reloaded view', wait, (v) => v.sources.length === 4)
      const row = view.sources.find((s) => s.id === fixtureId)
      if (row?.label !== RENAMED) throw new Error(`After the reload the fixture source is labelled ${JSON.stringify(row?.label)}`)
      const done = await until('the launch rescan after the reload', LAUNCH_SCAN_SECONDS, async () => (await eventsOf(ctx, 'scan-finished', 0)).at(0))
      ctx.info('launch rescan after reload', `${str(done.detail['outcome'])} in ${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
      const mine = savedEntries(ctx.profile).filter((e) => e['sourceId'] === fixtureId)
      if (mine.length === 0 || mine.some((e) => e['sourceLabel'] !== RENAMED)) throw new Error('The saved index lost the new label after the reload')
      ctx.info('after reload', `label kept on the source and on ${String(mine.length)} saved runs; sourceLabelCount ${String(view.sourceLabelCount)}`)
    })

    await ctx.step('removing the source drops its runs and leaves the folder as it was', async () => {
      const from = (await marks(ctx, 'runs:reader-event')).length
      await type(ctx, 'sources-id', fixtureId)
      const started = Date.now()
      const reply = await call(ctx, 'sources-remove', 'removeSource', wait)
      ctx.timing('removeSource reply (click to mark)', Date.now() - started)
      if (reply['ok'] !== true || !isRecord(reply['value'])) throw new Error(`removeSource gave ${JSON.stringify(reply)}`)
      const removed = num(reply['value']['removedRunCount'])
      if (removed === 0) throw new Error('removeSource removed no runs')
      await until('index-changed after the removal', wait, async () => (await eventsOf(ctx, 'index-changed', from)).at(0))
      const view = await nextView(ctx, 'the view without the fixture', wait, (v) => v.sources.length === 3)
      if (view.sources.some((s) => s.id === fixtureId)) throw new Error('The fixture source is still listed')
      await until('the saved index without the fixture runs', wait, () =>
        Promise.resolve(savedEntries(ctx.profile).some((e) => e['sourceId'] === fixtureId) ? undefined : true),
      )
      const left = readdirSync(fixture, { recursive: true }).length
      if (left !== fixtureFiles || !statSync(fixture).isDirectory()) throw new Error(`The fixture folder changed: ${String(fixtureFiles)} entries before, ${String(left)} after`)
      ctx.info('removeSource', `${String(removed)} runs removed, freedBytes ${String(num(reply['value']['freedBytes']))}; folder untouched (${String(left)} entries)`)
      await ctx.screenshot('sources-api')
    })
  },
})
