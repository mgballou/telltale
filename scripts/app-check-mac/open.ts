// Opens the Mac app from its .dmg, as a person would, and checks what it finds.
//
//   node scripts/app-check-mac/open.ts --dmg <Telltale.dmg> --out <folder>
//
// Runs on a Mac with nothing installed but Node, Git and Apple's tools. It copies the app
// out of the .dmg, marks it as downloaded, takes the mark off with the command SETUP.md
// gives, and opens it with `open`, which starts an app as Finder does. The app gets a
// made-up home folder and a scratch profile, and nothing else: no source list, no debug
// port, no test hook. It must find the three log folders and scan them. The check then
// compares the index and source list the app saved with the corpus, reads the run count off
// a picture of its window, and leaves the pictures in `--out`.

import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { arch, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Expected, Reported } from './home.ts'
import { differences, reportedIn, writeHome } from './home.ts'

const SCREEN = fileURLToPath(new URL('screen.swift', import.meta.url))
const SCAN_LIMIT_MS = 120_000

const say = (line: string): void => { process.stdout.write(`${line}\n`) }
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function tool(program: string, ...args: readonly string[]): { ok: boolean; out: string } {
  const done = spawnSync(program, args, { encoding: 'utf8', timeout: 90_000 })
  return { ok: done.status === 0, out: `${done.stdout}${done.stderr}`.trim() }
}

function must(program: string, ...args: readonly string[]): string {
  const done = tool(program, ...args)
  if (!done.ok) throw new Error(`${program} ${args.join(' ')} failed: ${done.out}`)
  return done.out
}

function json(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // Not written yet: the app replaces each file whole.
    return null
  }
}

/** Waits until the app has scanned every source and saved an index that has stopped growing. */
async function settled(profile: string, alive: () => boolean): Promise<Reported> {
  const until = Date.now() + SCAN_LIMIT_MS
  let last: Reported | null = null
  while (Date.now() < until) {
    if (!alive()) throw new Error('the app closed by itself')
    const now = reportedIn(json(join(profile, 'data', 'scan-index.json')), json(join(profile, 'config', 'sources.json')))
    const done = now.sources.length > 0 && now.sources.every((s) => s.scanned) && now.runs > 0
    if (done && last !== null && JSON.stringify(last) === JSON.stringify(now)) return now
    last = done ? now : null
    await sleep(2000)
  }
  const saw = reportedIn(json(join(profile, 'data', 'scan-index.json')), json(join(profile, 'config', 'sources.json')))
  throw new Error(`the scan did not finish in ${String(SCAN_LIMIT_MS / 1000)} s; the app had saved ${JSON.stringify({ runs: saw.runs, sources: saw.sources })}`)
}

function report(want: Expected, got: Reported): void {
  const rows = [
    ['Runs', want.runs, got.runs],
    ['Projects', want.projects, got.projects],
    ...Object.entries(want.byRunner).map(([runner, n]) => [`Runs by ${runner}`, n, got.byRunner[runner] ?? 0]),
  ]
  const table = [`Telltale on macOS ${must('sw_vers', '-productVersion')} (${arch()}, Darwin ${release()})`, '', '| | Corpus | App |', '| --- | ---: | ---: |', ...rows.map((r) => `| ${r.join(' | ')} |`), ''].join('\n')
  say(table)
  const summary = process.env['GITHUB_STEP_SUMMARY']
  if (summary !== undefined) appendFileSync(summary, `${table}\n`)
}

/** How far the window went when its top bar was pulled 60 right and 40 down. */
function pulled(pid: string, before: string): string {
  const drag = tool('swift', SCREEN, 'drag', pid)
  if (!drag.ok) return drag.out
  const at = (line: string): number[] => line.split(' ').slice(1, 3).map(Number)
  const from = at(before)
  return at(tool('swift', SCREEN, 'window', pid).out).map((n, i) => String(n - (from[i] ?? 0))).join(', ')
}

async function check(dmg: string, out: string, scratch: string): Promise<void> {
  const app = join(scratch, 'Applications', 'Telltale.app')
  const mount = join(scratch, 'dmg')
  must('hdiutil', 'attach', dmg, '-nobrowse', '-readonly', '-mountpoint', mount)
  try {
    must('ditto', join(mount, 'Telltale.app'), app)
  } finally {
    must('hdiutil', 'detach', mount, '-force')
  }
  say(`built for: ${must('lipo', '-archs', join(app, 'Contents', 'MacOS', 'runs'))}`)
  // A browser marks a download; `open` would then refuse an unsigned app.
  must('xattr', '-w', 'com.apple.quarantine', '0081;00000000;Safari;', app)
  say(`as downloaded, macOS says: ${tool('spctl', '--assess', '--type', 'execute', app).out.replaceAll(scratch, '')}`)
  must('xattr', '-dr', 'com.apple.quarantine', app)

  const home = join(scratch, 'home')
  const profile = join(scratch, 'profile')
  const want = writeHome(home)
  say(`corpus: ${String(want.runs)} runs in ${String(want.projects)} projects; ${String(want.inWorktree)} runs in a second worktree`)
  if (want.inWorktree === 0) throw new Error('the corpus put no run in the second worktree')

  const log = join(out, 'app.log')
  const started = Date.now()
  must('open', '-n', '--stdout', log, '--stderr', log, '--env', `HOME=${home}`, '--env', `RUNS_PROFILE=${profile}`, app)
  const pidOf = (): string => tool('pgrep', '-f', join(app, 'Contents', 'MacOS')).out.split('\n')[0] ?? ''
  for (let i = 0; i < 20 && pidOf() === ''; i += 1) await sleep(500)
  const pid = pidOf()
  if (pid === '') throw new Error(`the app did not start: ${existsSync(log) ? readFileSync(log, 'utf8').slice(-2000) : 'no output'}`)
  let dragged = ''
  try {
    const got = await settled(profile, () => pidOf() === pid)
    say(`scanned and saved ${String(Math.round((Date.now() - started) / 1000))} s after the start`)
    report(want, got)
    const off = differences(want, got)
    if (off.length > 0) throw new Error(off.join('\n'))
    say(`sources: ${got.sources.map((s) => s.runner).join(', ')}, each on this computer; named after it: ${String(got.sources.every((s) => s.label === tool('scutil', '--get', 'ComputerName').out))}`)
  } finally {
    const window = tool('swift', SCREEN, 'window', pid)
    say(`window: ${window.out}`)
    dragged = pulled(pid, window.out)
    tool('screencapture', '-x', join(out, 'screen.png'))
    if (window.ok) tool('screencapture', '-x', '-o', `-l${window.out.split(' ')[0] ?? ''}`, join(out, 'window.png'))
    tool('kill', pid)
  }
  say(`pulling the top bar moved the window by ${dragged}`)
  const picture = join(out, 'window.png')
  if (!existsSync(picture)) throw new Error('macOS gave no picture of the window')
  const words = must('swift', SCREEN, 'text', picture)
  say(`text in the window:\n${words.replace(/^/gm, '  ')}`)
}

async function main(argv: readonly string[]): Promise<number> {
  const after = (flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined)
  const dmg = after('--dmg')
  const out = after('--out')
  if (dmg === undefined || out === undefined) {
    process.stderr.write('usage: node scripts/app-check-mac/open.ts --dmg <Telltale.dmg> --out <folder>\n')
    return 2
  }
  mkdirSync(out, { recursive: true })
  // The full path: Git answers with links resolved, and `/var` on a Mac is one.
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'telltale-mac-')))
  try {
    await check(dmg, out, scratch)
    say('PASS')
    return 0
  } catch (error) {
    process.stderr.write(`FAILED: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
}

process.exitCode = await main(process.argv.slice(2))
