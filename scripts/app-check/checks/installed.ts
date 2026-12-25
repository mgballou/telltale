// `installed`: an installed app, with no developer tools on its PATH, reads made-up log folders
// and asks nothing of the network.
//
//   node scripts/app-check.mjs installed --exe <installed runs.exe> --bare-path --timeout 40
//
// Before launch it copies the fixture logs into the scratch profile and saves a source list that
// names only those folders, so the app looks for no other logs on this PC. The webview writes a
// net log from its start. The check also watches the TCP connections of the app's processes for
// 90 s, long enough for the webview's delayed tasks to run.

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { openSources, readScreen, sleep } from '../../app-check-m1/sources.ts'
import { SOURCES_CONFIG } from '../../app-check-m1/scan.ts'
import { pickRange, settled, until } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import { isOutside, outsideRequests } from '../netlog.ts'

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs')
const FOLDERS = [
  { runner: 'claude_code', fixture: 'claude', path: join('.claude', 'projects') },
  { runner: 'codex', fixture: 'codex', path: join('.codex', 'sessions') },
] as const
/** The webview's own updater first runs a minute after it starts. */
const WATCH_SECONDS = 90
/** The space in the folder's name makes every run prove that the path reaches the webview whole. */
const netLog = (profile: string): string => join(profile, 'net log', 'netlog.json')

/** TCP connections leaving the PC, held by the app or a process it started, sampled over the watch. */
function outsideConnections(pid: number): string[] {
  const script = `
$seen = @{}
$end = (Get-Date).AddSeconds(${String(WATCH_SECONDS)})
while ((Get-Date) -lt $end) {
  $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId
  $ids = @(${String(pid)})
  do { $more = @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $ids += $more } while ($more.Count -gt 0)
  Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess -and $_.RemoteAddress -notin '127.0.0.1','::1','0.0.0.0','::' } | ForEach-Object { $seen["$($_.RemoteAddress):$($_.RemotePort)"] = 1 }
  Start-Sleep -Milliseconds 250
}
"watched $($ids.Count)"
$seen.Keys`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
  const lines = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  const watched = Number(/^watched (\d+)$/.exec(lines[0] ?? '')?.[1])
  // The webview runs in processes of its own, so a watch of one process saw only half the app.
  if (result.status !== 0 || !(watched > 1)) throw new Error(`Could not watch the app's processes: ${result.stderr.trim() || lines.join(' ')}`)
  return lines.slice(1)
}

/** The program file of a running process. */
function programPath(pid: number): string {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${String(pid)}).Path`], { encoding: 'utf8' })
  return result.stdout.trim()
}

export default defineCheck({
  description: 'An installed app reads made-up log folders and makes no network request (use with --exe and --bare-path).',
  prepare(profile) {
    const now = Date.now()
    const sources = FOLDERS.map((folder) => {
      const rootPath = join(profile, 'logs', folder.path)
      cpSync(join(FIXTURES, folder.fixture), rootPath, { recursive: true })
      return { id: `src-installed-${folder.fixture}`, rootPath, runner: folder.runner, label: 'made-up', host: { kind: 'windows' }, addedAt: now, lastScannedAt: null }
    })
    mkdirSync(dirname(netLog(profile)), { recursive: true })
    mkdirSync(join(profile, 'config'), { recursive: true })
    writeFileSync(join(profile, 'config', SOURCES_CONFIG), `${JSON.stringify({ format: 1, sources }, null, 2)}\n`)
  },
  browserArgs: (profile) => [`--log-net-log=${netLog(profile)}`],
  async run(ctx) {
    const { page, timeoutSeconds } = ctx
    await ctx.step('the app is an installed one, on a bare PATH', () => {
      if (!ctx.barePath) return Promise.reject(new Error('Run with --bare-path: a developer PATH could be holding the app up'))
      const exe = programPath(ctx.pid)
      if (!existsSync(join(dirname(exe), 'uninstall.exe'))) {
        return Promise.reject(new Error(`Run with --exe <installed runs.exe>: "${exe}" has no uninstaller beside it`))
      }
      ctx.info('program', exe)
      return Promise.resolve()
    })
    await ctx.step('the Index draws the made-up runs', async () => {
      // The first page can still be loading; a read then lands in a context that goes away.
      await page.waitForLoadState('load')
      await page.getByTestId('topbar-range').waitFor()
      await settled(ctx, timeoutSeconds)
      // The fixtures carry fixed dates, which leave the default 30 days behind.
      await pickRange(ctx, 'All')
      const screen = await settled(ctx, timeoutSeconds)
      if (!screen.state?.dots) throw new Error('No runs were drawn')
      ctx.info('runs drawn', String(screen.state.dots))
      await ctx.screenshot('installed-index')
    })
    await ctx.step('both made-up folders are read, and no other', async () => {
      await openSources(ctx)
      const rows = await until(ctx, 'two scanned sources', timeoutSeconds, async () => {
        const seen = (await readScreen(ctx)).rows
        return seen.length > 0 && seen.every((row) => row.state !== 'scanning') ? seen : undefined
      })
      if (rows.length !== FOLDERS.length) throw new Error(`Expected ${String(FOLDERS.length)} folders, the app lists ${String(rows.length)}`)
      for (const row of rows) {
        if (row.state === 'error' || !row.path.startsWith(ctx.profile) || !(Number(row.files) > 0)) {
          throw new Error(`A made-up folder was not read: ${JSON.stringify({ state: row.state, path: row.path, files: row.files })}`)
        }
        ctx.info(row.runner, `${row.files} files, ${row.state}`)
      }
      await ctx.screenshot('installed-sources')
    })
    await ctx.step('no connection leaves the PC', () => {
      const seen = outsideConnections(ctx.pid)
      if (seen.length > 0) throw new Error(`The app's processes connected to ${seen.join(', ')}`)
      return Promise.resolve()
    })
    await ctx.step('no page or webview request leaves the PC', async () => {
      const loaded: unknown = await page.evaluate("performance.getEntriesByType('resource').map((entry) => entry.name)")
      // The webview writes its log in batches; a reload pushes the events of the watch to disk.
      await page.reload()
      await page.getByTestId('app-name').waitFor()
      await sleep(3000)
      const fromPage = Array.isArray(loaded) ? loaded.filter((name): name is string => typeof name === 'string' && isOutside(name)) : []
      const log = readFileSync(netLog(ctx.profile), 'utf8')
      if (!log.includes('"events"')) throw new Error('The webview wrote no net log')
      const outside = [...new Set([...fromPage, ...outsideRequests(log)])]
      ctx.info('net log', `${String(log.length)} characters`)
      if (outside.length > 0) throw new Error(`Requests left the PC: ${outside.join(', ')}`)
    })
  },
})
