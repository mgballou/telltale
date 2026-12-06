// `focus`: the window regaining focus after five minutes or more
// starts an incremental rescan; sooner does not.
//
//   node scripts/app-check.mjs focus               one real wait of more than five minutes
//   node scripts/app-check.mjs focus --early-only  stop after the early refocus (a quick try of the steps)
//
// Registered by `scripts/app-check/checks/focus.ts`. Runs under Windows Node next to the app.
// It starts from the snapshot `scan --cold` saved, so the launch rescan is short and the
// five minutes start when it ends. The focus changes are real Windows ones: the check
// minimizes the window and restores it through user32, as a person switching away and back
// would. It listens for the page's own `focus` events; the app has no test hook.
// It prints counts and timings only.

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import {
  SNAPSHOT,
  Stream,
  addFolders,
  mb,
  num,
  openReadouts,
  reportSnapshotLoaded,
  rootsOf,
  savedSnapshot,
  secs,
  sleep,
  str,
  wslPlace,
} from './scan.ts'

/** `FOCUS_RESCAN_AFTER_MS` in `apps/runs/src/reader/sources/focus.ts`. */
const RULE_MS = 300_000
/** The early refocus, well inside the five minutes. */
const EARLY_MS = 60_000
/** The late refocus, past the five minutes with room for clock skew between page and check. */
const LATE_MS = RULE_MS + 15_000
/** How long a refocus may take to ask for a rescan, and how long a quiet one is watched. */
const ASK_WITHIN_MS = 15_000
const FOCUS_MARK = 'check:window-focus'
const BLUR_MARK = 'check:window-blur'

/** Milliseconds on the page's clock (`performance.now()`), the clock its marks use. */
async function pageNow(ctx: CheckContext): Promise<number> {
  return num(await ctx.page.evaluate('performance.now()'))
}

/**
 * The page's own focus and blur events become marks the check can read. Installed once per page.
 * Playwright turns on DevTools focus emulation when it attaches, so the page always reads as
 * focused and the window's real focus changes never reach it; turn that off first.
 */
async function listenForFocus(ctx: CheckContext): Promise<void> {
  const cdp = await ctx.page.context().newCDPSession(ctx.page)
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
  await cdp.detach()
  await ctx.page.evaluate(`(() => {
    if (window.__checkFocusListening) return
    window.__checkFocusListening = true
    window.addEventListener('focus', () => performance.mark(${JSON.stringify(FOCUS_MARK)}))
    window.addEventListener('blur', () => performance.mark(${JSON.stringify(BLUR_MARK)}))
  })()`)
}

/**
 * Brings runs.exe's main window to the front, minimizes it, then restores it to the front,
 * through user32 from PowerShell: a person switching away and back. Windows lets a background
 * process take the foreground only while its thread shares input with the foreground thread,
 * so the script attaches to that thread first, and falls back to `SwitchToThisWindow`. It
 * sends no keys or clicks. Prints whether the window ended in front.
 */
function switchAwayAndBack(pid: number): string {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace RxCheck -Name User32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(System.IntPtr h);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, System.IntPtr pid);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
[DllImport("user32.dll")] public static extern void SwitchToThisWindow(System.IntPtr h, bool altTab);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
'@
function Front([System.IntPtr]$h) {
  $u = [RxCheck.User32]
  $fg = $u::GetForegroundWindow()
  $other = $u::GetWindowThreadProcessId($fg, [System.IntPtr]::Zero)
  $me = $u::GetCurrentThreadId()
  $joined = $false
  if ($other -ne 0 -and $other -ne $me) { $joined = $u::AttachThreadInput($me, $other, $true) }
  $u::ShowWindow($h, 9) | Out-Null
  $u::BringWindowToTop($h) | Out-Null
  $u::SetForegroundWindow($h) | Out-Null
  if ($joined) { $u::AttachThreadInput($me, $other, $false) | Out-Null }
  Start-Sleep -Milliseconds 300
  if ($u::GetForegroundWindow() -ne $h) { $u::SwitchToThisWindow($h, $true); Start-Sleep -Milliseconds 300 }
  return ($u::GetForegroundWindow() -eq $h)
}
$h = (Get-Process -Id ${String(pid)}).MainWindowHandle
if ($h -eq [System.IntPtr]::Zero) { throw 'runs.exe has no main window' }
$first = Front $h
Start-Sleep -Milliseconds 800
[RxCheck.User32]::ShowWindow($h, 6) | Out-Null
Start-Sleep -Milliseconds 1500
$back = Front $h
"first $(if ($first) { 'in front' } else { 'not in front' }), back $(if ($back) { 'in front' } else { 'not in front' })"
`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  })
  if (result.status !== 0) throw new Error(`PowerShell could not switch the window: ${(result.stderr || result.stdout).trim().slice(-300)}`)
  return result.stdout.trim()
}

interface Refocus {
  /** Page time of the first focus event the switch caused: the one the rule judges. */
  readonly at: number
  /** Milliseconds from the last `scan-finished` to that focus event. */
  readonly sinceFinish: number
}

/** Page times of the marks named `name` at or after `from`. */
async function marksSince(ctx: CheckContext, name: string, from: number): Promise<number[]> {
  const raw: unknown = await ctx.page.evaluate(`performance.getEntriesByName(${JSON.stringify(name)}).map((e) => e.startTime)`)
  return Array.isArray(raw) ? raw.filter((t): t is number => typeof t === 'number' && t >= from) : []
}

/**
 * Switches away and back, and reads the page's focus events. The switch brings the window to
 * the front first, so it can be the first focus event that asks for a rescan; the minimize and
 * restore after it then land while that scan runs.
 */
async function refocus(ctx: CheckContext, finishedAt: number, label: string): Promise<Refocus> {
  await listenForFocus(ctx)
  const from = await pageNow(ctx)
  const front = switchAwayAndBack(ctx.pid)
  const deadline = Date.now() + 10_000
  let focuses = await marksSince(ctx, FOCUS_MARK, from)
  while (focuses.length === 0) {
    if (Date.now() > deadline) {
      const blurs = (await marksSince(ctx, BLUR_MARK, from)).length
      throw new Error(`No focus event after the window came back (${front}; ${String(blurs)} blur events)`)
    }
    await sleep(200)
    focuses = await marksSince(ctx, FOCUS_MARK, from)
  }
  const at = Math.min(...focuses)
  const blurs = (await marksSince(ctx, BLUR_MARK, from)).length
  const sinceFinish = at - finishedAt
  ctx.info(`${label}: window`, `${front}; ${String(focuses.length)} focus and ${String(blurs)} blur events`)
  ctx.info(`${label}: first focus came`, `${secs(sinceFinish)} after the last scan-finished`)
  return { at, sinceFinish }
}

/** Watches for `ASK_WITHIN_MS` and fails if a scan starts after the focus. */
async function expectNoRescan(ctx: CheckContext, stream: Stream, focus: Refocus, label: string): Promise<void> {
  const from = stream.events.length
  const until = Date.now() + ASK_WITHIN_MS
  while (Date.now() < until) {
    await stream.poll()
    const started = stream.of('scan-started', from).find((e) => e.at >= focus.at)
    if (started !== undefined) {
      throw new Error(`${label}: a ${str(started.detail['mode'])} scan started ${secs(started.at - focus.at)} after a focus ${secs(focus.sinceFinish)} after the last scan`)
    }
    await sleep(500)
  }
  ctx.info(`${label}: rescans started`, `none in ${secs(ASK_WITHIN_MS)}`)
}

/** Waits until `targetMs` have passed on the page clock since `finishedAt`, printing a heartbeat each minute. */
async function waitOnPageClock(ctx: CheckContext, stream: Stream, finishedAt: number, targetMs: number): Promise<void> {
  const from = stream.events.length
  let lastBeat = 0
  for (;;) {
    const elapsed = (await pageNow(ctx)) - finishedAt
    if (elapsed >= targetMs) return
    await stream.poll()
    const started = stream.of('scan-started', from)[0]
    if (started !== undefined) throw new Error(`A ${str(started.detail['mode'])} scan started on its own during the wait`)
    if (Date.now() - lastBeat >= 60_000) {
      lastBeat = Date.now()
      ctx.info('waiting', `${secs(elapsed)} of ${secs(targetMs)} since the last scan-finished`)
    }
    await sleep(Math.min(5000, Math.max(200, targetMs - elapsed)))
  }
}

async function run(ctx: CheckContext): Promise<void> {
  const earlyOnly = ctx.args.includes('--early-only')
  const place = await ctx.step('find the WSL sources', () => Promise.resolve(wslPlace()))
  const roots = rootsOf(place)
  await ctx.step('the reader readout is up', () => openReadouts(ctx, 'scan-readout'))

  const keep = savedSnapshot()
  await ctx.step('put the last cold snapshot in the profile', () => {
    if (!existsSync(keep)) throw new Error(`No saved snapshot at ${keep}: run scan --cold first`)
    mkdirSync(join(ctx.profile, 'data'), { recursive: true })
    copyFileSync(keep, join(ctx.profile, 'data', SNAPSHOT))
    ctx.info('snapshot file', mb(statSync(keep).size))
    return Promise.resolve()
  })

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

  const launchFinished = await ctx.step('the launch rescan finishes', async () => {
    const started = await stream.until('scan-started', () => stream.of('scan-started')[0])
    const from = stream.events.indexOf(started)
    const finished = await stream.until('scan-finished', () => stream.of('scan-finished', from)[0])
    ctx.info('launch rescan', `${str(started.detail['mode'])}, ${str(finished.detail['outcome'])} in ${secs(num(finished.detail['elapsed']))}`)
    return finished
  })

  const early = await ctx.step('a focus after one minute asks for nothing', async () => {
    await waitOnPageClock(ctx, stream, launchFinished.at, EARLY_MS)
    const focus = await refocus(ctx, launchFinished.at, 'early focus')
    if (focus.sinceFinish >= RULE_MS) throw new Error(`The early focus came ${secs(focus.sinceFinish)} after the scan, past the rule`)
    await expectNoRescan(ctx, stream, focus, 'early focus')
    return focus
  })
  if (earlyOnly) {
    ctx.info('stopped', '--early-only: no five-minute wait')
    return
  }

  const waitStart = Date.now()
  await ctx.step('wait more than five minutes with no scan', async () => {
    await waitOnPageClock(ctx, stream, launchFinished.at, LATE_MS)
    ctx.timing('real wait after the early focus', Date.now() - waitStart)
  })

  const late = await ctx.step('a focus after five minutes starts one incremental rescan', async () => {
    const from = stream.events.length
    const focus = await refocus(ctx, launchFinished.at, 'late focus')
    if (focus.sinceFinish < RULE_MS) throw new Error(`The late focus came ${secs(focus.sinceFinish)} after the scan, inside the rule`)
    const deadline = Date.now() + ASK_WITHIN_MS
    const started = await stream.until('scan-started after the focus', () => {
      const found = stream.of('scan-started', from).find((e) => e.at >= focus.at)
      if (found === undefined && Date.now() > deadline) throw new Error(`No scan started within ${secs(ASK_WITHIN_MS)} of the focus`)
      return found
    })
    const delay = started.at - focus.at
    if (delay > ASK_WITHIN_MS) throw new Error(`The rescan started ${secs(delay)} after the focus`)
    if (started.detail['mode'] !== 'incremental') throw new Error(`The focus rescan ran in ${str(started.detail['mode'])} mode`)
    const ids = Array.isArray(started.detail['sourceIds']) ? started.detail['sourceIds'].length : 0
    ctx.timing('late focus: focus event to scan-started', delay)
    ctx.info('late focus: rescan', `incremental over ${String(ids)} sources`)
    const startIndex = stream.events.indexOf(started)
    const finished = await stream.until('scan-finished', () => stream.of('scan-finished', startIndex)[0])
    const starts = stream.of('scan-started', from).filter((e) => e.at >= focus.at).length
    ctx.info('late focus: outcome', `${str(finished.detail['outcome'])} in ${secs(num(finished.detail['elapsed']))}; ${String(starts)} scan started`)
    const changed = stream.of('index-changed', startIndex).length
    ctx.info('late focus: index-changed', String(changed))
    if (starts !== 1) throw new Error(`${String(starts)} scans started after one focus`)
    return finished
  })

  await ctx.step('a focus right after that rescan asks for nothing', async () => {
    await sleep(5000)
    const focus = await refocus(ctx, late.at, 'focus after the rescan')
    await expectNoRescan(ctx, stream, focus, 'focus after the rescan')
  })

  ctx.info('summary', `early focus at ${secs(early.sinceFinish)}: no scan; late focus past ${secs(RULE_MS)}: one incremental rescan`)
  ctx.info('scans started in the check', String(stream.of('scan-started').length))
  await ctx.step('screenshot', async () => {
    await ctx.screenshot('focus')
  })
}

export default defineCheck({
  description: 'The focus rule with a real wait: a refocus after one minute asks for nothing; one after five minutes starts one incremental rescan.',
  flags: ['--early-only'],
  run,
})
