// `counts`: the app's file, run and project counts match the scratch
// report on the same logs, and projects fold worktrees through the host's `git`.
//
//   node scripts/app-check.mjs counts
//
// Registered by `scripts/app-check/checks/counts.ts`. Runs under Windows Node next to the app.
// It starts the app from the snapshot `scan --cold` saved, lets the launch rescan bring the
// index up to date, and reads the snapshot the app then writes. At once it runs
// `pnpm --filter scratch-report start --index` inside WSL on the same three folders, and
// compares the two snapshots: files, runs by runner, projects, and cwds folded into another
// project. Your agents write logs all the time, so a difference is allowed only where the file
// behind it was written after the app's rescan began. It prints counts only.

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import {
  SNAPSHOT,
  Stream,
  addFolders,
  isRecord,
  mb,
  num,
  openReadouts,
  reportSnapshotLoaded,
  rootsOf,
  savedSnapshot,
  secs,
  str,
  wslPlace,
} from './scan.ts'

type Place = { readonly distro: string; readonly home: string }

interface Counted {
  /** Normalized path to size and mtime. */
  readonly files: ReadonlyMap<string, { readonly size: number; readonly mtimeMs: number }>
  /** Run id to runner and the normalized paths of its files. */
  readonly runs: ReadonlyMap<string, { readonly runner: string; readonly projectId: string; readonly files: readonly string[] }>
  readonly projects: ReadonlySet<string>
  readonly folded: number
}

/** A Linux path for either side: the app keeps `\\wsl.localhost\<distro>\...`, the report keeps `/...`. */
function linuxPath(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  const match = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)$/i.exec(slashed)
  return match?.[1] ?? slashed
}

function countSnapshot(file: string): Counted {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isRecord(raw)) throw new Error(`${file} is not a snapshot`)
  const files = new Map<string, { size: number; mtimeMs: number }>()
  for (const f of Array.isArray(raw['files']) ? raw['files'] : []) {
    if (isRecord(f)) files.set(linuxPath(str(f['path'])), { size: num(f['sizeBytes']), mtimeMs: num(f['mtimeMs']) })
  }
  const runs = new Map<string, { runner: string; projectId: string; files: string[] }>()
  for (const e of Array.isArray(raw['entries']) ? raw['entries'] : []) {
    if (!isRecord(e)) continue
    const prints = Array.isArray(e['fileFingerprints']) ? e['fileFingerprints'] : []
    const paths = prints.flatMap((p: unknown) => (isRecord(p) ? [linuxPath(str(p['path']))] : []))
    runs.set(str(e['runId']), { runner: str(e['runner']), projectId: linuxPath(str(e['projectId'])), files: paths })
  }
  const projects = new Set<string>()
  let folded = 0
  for (const p of Array.isArray(raw['projects']) ? raw['projects'] : []) {
    if (!isRecord(p)) continue
    projects.add(linuxPath(str(p['id'])))
    const root = p['repoRoot'] === null ? null : linuxPath(str(p['repoRoot']))
    for (const cwd of Array.isArray(p['worktreePaths']) ? p['worktreePaths'] : []) {
      if (linuxPath(str(cwd)) !== root) folded += 1
    }
  }
  return { files, runs, projects, folded }
}

function byRunner(c: Counted): string {
  const n = new Map<string, number>()
  for (const r of c.runs.values()) n.set(r.runner, (n.get(r.runner) ?? 0) + 1)
  return ['claude_code', 'codex', 'agy'].map((k) => `${k} ${String(n.get(k) ?? 0)}`).join(', ')
}

/** The repo's Linux path, from where this file sits on the WSL share. */
function repoLinuxPath(): string {
  const here = linuxPath(fileURLToPath(import.meta.url))
  const at = here.lastIndexOf('/scripts/app-check-m1/')
  if (at < 0) throw new Error(`Cannot find the repo from ${here}`)
  return here.slice(0, at)
}

interface Report {
  readonly lines: readonly string[]
  readonly ms: number
}

/** Runs the scratch report inside WSL and keeps the lines that hold counts. */
function runReport(place: Place): Report {
  const repo = repoLinuxPath()
  // A login shell from wsl.exe reads ~/.profile but not the PATH lines ~/.bashrc keeps for
  // interactive shells, so name the usual user bin folders for pnpm and node.
  const path = 'export PATH="$HOME/.npm-global/bin:$HOME/.local/share/pnpm/bin:$HOME/.local/share/pnpm:$HOME/.local/bin:$PATH"'
  const command = `${path}; cd '${repo}' && timeout 1500 pnpm --silent --filter scratch-report start --index`
  const started = Date.now()
  let last = ''
  // Under load, WSL can fail to start a program; try up to four times, as win.py does.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const result = spawnSync('wsl.exe', ['-d', place.distro, '--', 'bash', '-lc', command], {
      encoding: 'utf8',
      timeout: 1_600_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    })
    const out = result.stdout.replace(/\0/g, '')
    if (result.status === 0 && out.includes('snapshot saved')) {
      const keep = /^(scratch report|snapshot|scan:|files read|runs:|changed:|projects:|problems:|elapsed:)/
      return { lines: out.split('\n').filter((l) => keep.test(l)), ms: Date.now() - started }
    }
    last = (result.stderr || out).replace(/\0/g, '').trim().slice(-400)
    // Retry only when the report never started: WSL interop fails in more than one way under load.
    if (out.includes('scratch report --index')) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
  }
  throw new Error(`The scratch report failed: ${last}`)
}

/** Paths in `a` but not in `b`. */
const missingFrom = <T>(a: ReadonlyMap<string, T> | ReadonlySet<string>, b: ReadonlyMap<string, unknown> | ReadonlySet<string>): string[] =>
  [...a.keys()].filter((k) => !b.has(k))

async function run(ctx: CheckContext): Promise<void> {
  const place = await ctx.step('find the WSL sources', () => Promise.resolve(wslPlace()))
  const roots = rootsOf(place)
  await ctx.step('the reader readout is up', () => openReadouts(ctx, 'scan-readout'))

  await ctx.step('put the last cold snapshot in the profile', () => {
    const keep = savedSnapshot()
    if (!existsSync(keep)) throw new Error(`No saved snapshot at ${keep}: run scan --cold first`)
    mkdirSync(join(ctx.profile, 'data'), { recursive: true })
    copyFileSync(keep, join(ctx.profile, 'data', SNAPSHOT))
    ctx.info('snapshot file', mb(statSync(keep).size))
    return Promise.resolve()
  })

  // A file written after this moment may have changed after the app read it.
  const relaunchedAt = Date.now()
  await ctx.step('relaunch the reader with the three folders', async () => {
    await addFolders(ctx, roots)
    await ctx.page.reload()
    await openReadouts(ctx, 'scan-readout')
  })
  const stream = new Stream(ctx)
  await ctx.step('the index loads from the snapshot', async () => {
    const loaded = await stream.until('snapshot-loaded', () => stream.note('snapshot-loaded'))
    if (loaded.detail['state'] !== 'loaded') throw new Error(`The snapshot did not load: ${str(loaded.detail['state'])}`)
    reportSnapshotLoaded(ctx, loaded)
  })

  await ctx.step('the launch rescan brings the index up to date and saves it', async () => {
    const started = await stream.until('scan-started', () => stream.of('scan-started')[0])
    const from = stream.events.indexOf(started)
    const finished = await stream.until('scan-finished', () => stream.of('scan-finished', from)[0])
    if (finished.detail['outcome'] !== 'done') throw new Error(`The launch rescan ended ${str(finished.detail['outcome'])}`)
    ctx.info('launch rescan', `${str(started.detail['mode'])} in ${secs(num(finished.detail['elapsed']))}`)
    await stream.until('snapshot-saved', () => stream.note('snapshot-saved'))
  })

  const appFile = join(ctx.profile, 'data', SNAPSHOT)
  const app = await ctx.step('count the app snapshot', () => Promise.resolve(countSnapshot(appFile)))
  ctx.info('app: files', String(app.files.size))
  ctx.info('app: runs', `${String(app.runs.size)} (${byRunner(app)})`)
  ctx.info('app: projects', `${String(app.projects.size)}; cwds folded into another project: ${String(app.folded)}`)

  const report = await ctx.step('run the scratch report on the same logs', () => Promise.resolve(runReport(place)))
  for (const line of report.lines) ctx.info('scratch report', line)
  ctx.timing('scratch report, started after the app rescan', report.ms)

  const reportFile = `\\\\wsl.localhost\\${place.distro}${place.home.replace(/\//g, '\\')}\\.cache\\runs-scratch\\index.json`
  const scratch = await ctx.step('count the scratch report snapshot', () => Promise.resolve(countSnapshot(reportFile)))
  ctx.info('report: files', String(scratch.files.size))
  ctx.info('report: runs', `${String(scratch.runs.size)} (${byRunner(scratch)})`)
  ctx.info('report: projects', `${String(scratch.projects.size)}; cwds folded into another project: ${String(scratch.folded)}`)

  await ctx.step('every difference is a file written after the app rescan began', () => {
    // A file counts as live when the report saw it written after the app's rescan began.
    const live = (path: string): boolean => (scratch.files.get(path)?.mtimeMs ?? 0) >= relaunchedAt - 2000
    const filesOnlyApp = missingFrom(app.files, scratch.files)
    const filesOnlyReport = missingFrom(scratch.files, app.files)
    const filesDiffering = [...app.files].filter(([p, f]) => {
      const other = scratch.files.get(p)
      // Windows and Linux round a file's time differently over the share: within 1 s is the same time.
      return other !== undefined && (other.size !== f.size || Math.abs(other.mtimeMs - f.mtimeMs) >= 1000)
    }).map(([p]) => p)
    const runsOnlyApp = missingFrom(app.runs, scratch.runs)
    const runsOnlyReport = missingFrom(scratch.runs, app.runs)
    const projectsOnlyApp = missingFrom(app.projects, scratch.projects)
    const projectsOnlyReport = missingFrom(scratch.projects, app.projects)
    ctx.info('files only in the app, only in the report, changed between', `${String(filesOnlyApp.length)}, ${String(filesOnlyReport.length)}, ${String(filesDiffering.length)}`)
    ctx.info('runs only in the app, only in the report', `${String(runsOnlyApp.length)}, ${String(runsOnlyReport.length)}`)
    ctx.info('projects only in the app, only in the report', `${String(projectsOnlyApp.length)}, ${String(projectsOnlyReport.length)}`)

    const unexplained: string[] = []
    const liveFiles = [...filesOnlyReport, ...filesDiffering].filter(live).length
    ctx.info('of the report-side file differences, written after the app rescan began', `${String(liveFiles)} of ${String(filesOnlyReport.length + filesDiffering.length)}`)
    if (filesOnlyApp.length > 0) unexplained.push(`${String(filesOnlyApp.length)} files only in the app`)
    const staleFiles = filesOnlyReport.length + filesDiffering.length - liveFiles
    if (staleFiles > 0) unexplained.push(`${String(staleFiles)} file differences not written after the app rescan began`)
    const runIsLive = (id: string): boolean => (scratch.runs.get(id)?.files ?? []).some(live)
    const staleRuns = runsOnlyReport.filter((id) => !runIsLive(id)).length
    if (runsOnlyApp.length > 0) unexplained.push(`${String(runsOnlyApp.length)} runs only in the app`)
    if (staleRuns > 0) unexplained.push(`${String(staleRuns)} runs only in the report from files not written after the app rescan began`)
    if (projectsOnlyApp.length > 0) unexplained.push(`${String(projectsOnlyApp.length)} projects only in the app`)
    const liveProjects = new Set<string>()
    for (const id of runsOnlyReport) if (runIsLive(id)) liveProjects.add(scratch.runs.get(id)?.projectId ?? '')
    const staleProjects = projectsOnlyReport.filter((id) => !liveProjects.has(id)).length
    if (staleProjects > 0) unexplained.push(`${String(staleProjects)} projects only in the report with no run written after the app rescan began`)
    if (app.folded === 0) unexplained.push('the app folded no cwd into another project')
    if (unexplained.length > 0) throw new Error(unexplained.join('; '))
    return Promise.resolve()
  })
}

export default defineCheck({
  description: "The app's file, run and project counts against the scratch report on the same logs, and worktrees folded through the host's git.",
  run,
})
