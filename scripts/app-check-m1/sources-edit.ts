// `sources-edit`: add, relabel, rescan and remove a fixture folder on the Sources screen
// of the built app, and the warning and error badges.
//
//   node scripts/app-check.mjs sources-edit
//
// Two folders, both copies of the package's fictional Codex fixture, go in the scratch profile:
// `team-export`, with two malformed lines added to one log, and `old-export`, which the check
// deletes after adding it.
//
// 1. "+ Add folder" is clicked for real, and the real Windows folder picker opens. The check
//    fills the picker's Folder box and presses "Select Folder" through UI Automation and Win32
//    messages (no mouse), then the app's own code adds and scans the folder.
// 2. The new row scans and shows `2 malformed lines` in the warning color.
// 3. Its label edits in place: Esc cancels, Enter commits, and `config/sources.json` keeps it.
// 4. Its row rescan shows `scanning…` and returns to its status.
// 5. `old-export` is added, deleted on disk and rescanned: `folder missing` in red.
// 6. Each is removed through the confirm dialog; Cancel first keeps the row. The fixture folder
//    that stays on disk is left as it was.
//
// Registered by `scripts/app-check/checks/sources-edit.ts`. It waits for the launch scan of your
// three defaults first, so the fixture scans alone; it prints only fixture names and counts.

import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { openSources, readScreen, settled, statusLog, until, waitForLaunchScan, watchStatus } from './sources.ts'
import type { RowSeen } from './sources.ts'

/** The repo on the WSL share, from where this file sits. */
function repoOnShare(): string {
  const here = fileURLToPath(import.meta.url)
  const match = /^(\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+\\.*)\\scripts\\app-check-m1\\sources-edit\.ts$/i.exec(here)
  if (match?.[1] === undefined) throw new Error(`This check must run from the WSL share; it is at ${here}`)
  return match[1]
}

/**
 * Drives the real Windows folder picker that "+ Add folder" opens. Windows Node runs PowerShell,
 * which finds the dialog runs.exe owns through UI Automation, types the folder into its Folder box
 * (`Edit` 1152) and presses "Select Folder" (`Button` 1). Both are plain Win32 controls that UI
 * Automation lists only in its raw view, so the script sends them `WM_SETTEXT` and `BM_CLICK`.
 * The page's IPC cannot be stubbed instead: Tauri freezes `__TAURI_INTERNALS__.invoke`, and
 * WebView2 serves `ipc.localhost` past the DevTools Fetch domain.
 */
const PICK_SCRIPT = String.raw`
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class RxWin {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, string l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
}
"@
$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
function Find($el, $class, $id, $depth) {
  if ($depth -gt 12) { return $null }
  $ch = $walker.GetFirstChild($el)
  while ($ch -ne $null) {
    if ($ch.Current.ClassName -eq $class -and $ch.Current.AutomationId -eq $id) { return $ch }
    $hit = Find $ch $class $id ($depth + 1)
    if ($hit -ne $null) { return $hit }
    $ch = $walker.GetNextSibling($ch)
  }
  return $null
}
$deadline = (Get-Date).AddSeconds(20)
$dialog = $null; $edit = $null; $select = $null
while (($edit -eq $null -or $select -eq $null) -and (Get-Date) -lt $deadline) {
  foreach ($w in $A::RootElement.FindAll($TS::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $AppPid)))) {
    $d = if ($w.Current.ClassName -eq '#32770') { $w } else { $w.FindFirst($TS::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, '#32770'))) }
    if ($d -ne $null) { $dialog = $d }
  }
  if ($dialog -ne $null) { $edit = Find $dialog 'Edit' '1152' 0; $select = Find $dialog 'Button' '1' 0 }
  if ($edit -eq $null -or $select -eq $null) { Start-Sleep -Milliseconds 250 }
}
if ($dialog -eq $null) { Write-Output 'NO-DIALOG'; exit 3 }
if ($edit -eq $null -or $select -eq $null) { Write-Output 'NO-CONTROLS'; exit 4 }
$WM_SETTEXT = 0x000C; $BM_CLICK = 0x00F5
[void][RxWin]::SendMessage([IntPtr]$edit.Current.NativeWindowHandle, $WM_SETTEXT, [IntPtr]::Zero, $Folder)
Write-Output ("DIALOG '" + $dialog.Current.Name + "', pressing '" + $select.Current.Name + "'")
[void][RxWin]::SendMessage([IntPtr]$select.Current.NativeWindowHandle, $BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'PICKED'
`

function pickInNativeDialog(appPid: number, folder: string): string {
  const script = `$AppPid = ${String(appPid)}\n$Folder = '${folder.replaceAll("'", "''")}'\n${PICK_SCRIPT}`
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  })
  const said = `${run.stdout}${run.stderr}`.trim()
  if (run.status !== 0 || !said.includes('PICKED')) throw new Error(`The folder picker was not driven (exit ${String(run.status)}): ${said.slice(0, 400)}`)
  return said.split(/\r?\n/)[0] ?? ''
}

export async function pickAndAdd(ctx: CheckContext, folder: string): Promise<RowSeen> {
  const before = (await readScreen(ctx)).rows.length
  const t0 = Date.now()
  await ctx.page.getByRole('button', { name: 'Add folder' }).click()
  const said = pickInNativeDialog(ctx.pid, folder)
  ctx.timing('click to folder picked in the native dialog', Date.now() - t0)
  ctx.info('picker', said)
  const row = await until('the new row', 30, async () => {
    const s = await readScreen(ctx)
    return s.rows.length > before ? s.rows.find((r) => r.path.toLowerCase() === folder.toLowerCase()) : undefined
  })
  ctx.timing('click to new row', Date.now() - t0)
  return row
}

async function rowOf(ctx: CheckContext, id: string): Promise<RowSeen | undefined> {
  return (await readScreen(ctx)).rows.find((r) => r.id === id)
}

async function settledRow(ctx: CheckContext, id: string, what: string, seconds: number): Promise<RowSeen> {
  return until(what, seconds, async () => {
    const s = await readScreen(ctx)
    const row = s.rows.find((r) => r.id === id)
    return row !== undefined && row.state !== 'scanning' && row.lastScan !== 'never' && !s.rescanBusy ? row : undefined
  })
}

const rowLocator = (ctx: CheckContext, id: string) => ctx.page.locator(`tr[data-row-id="${id}"]`)

async function removeThroughDialog(ctx: CheckContext, row: RowSeen, still: string): Promise<void> {
  const tr = rowLocator(ctx, row.id)
  await tr.hover()
  await tr.getByRole('button', { name: `Remove ${row.path}` }).click()
  const dialog = ctx.page.getByRole('dialog')
  await dialog.waitFor()
  if (still !== '') ctx.info('confirm dialog', await ctx.screenshot(still))
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'detached' })
  if ((await rowOf(ctx, row.id)) === undefined) throw new Error('Cancel removed the row')
  await tr.hover()
  await tr.getByRole('button', { name: `Remove ${row.path}` }).click()
  await dialog.waitFor()
  const t0 = Date.now()
  await dialog.getByRole('button', { name: 'Remove' }).click()
  await until('the row to go', 30, async () => ((await rowOf(ctx, row.id)) === undefined ? true : undefined))
  ctx.timing('Remove to row gone', Date.now() - t0)
}

const FIXTURE_LABEL = 'team-export'
const RENAMED = 'team-export-b'
const MALFORMED = ['{"type":"event_msg","payload":', 'not json at all']

export default defineCheck({
  description: 'Add a fixture folder through the picker, relabel it inline (Esc, Enter), rescan it, see the warning and folder-missing badges, and remove through the confirm dialog.',
  async run(ctx) {
    const wait = Math.max(ctx.timeoutSeconds, 60)
    const fixture = `${repoOnShare()}\\packages\\agent-logs\\fixtures\\runs\\codex`
    const base = join(ctx.profile, 'sources-edit')
    const team = join(base, FIXTURE_LABEL)
    const old = join(base, 'old-export')

    const fixtureFiles = await ctx.step('copy the fictional Codex fixture into two folders', () => {
      cpSync(fixture, team, { recursive: true })
      cpSync(fixture, old, { recursive: true })
      const logs = readdirSync(team, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).sort()
      const first = logs[0]
      if (first === undefined) throw new Error('The fixture has no .jsonl log')
      appendFileSync(join(team, first), `${MALFORMED.join('\n')}\n`)
      ctx.info('fixture', `${String(logs.length)} Codex logs in each copy; 2 malformed lines added to one in ${FIXTURE_LABEL}`)
      return Promise.resolve(readdirSync(team, { recursive: true }).length)
    })

    await ctx.step('Sources opens and the launch scan settles', async () => {
      await openSources(ctx)
      await waitForLaunchScan(ctx, 3)
      await watchStatus(ctx)
    })

    const added = await ctx.step('+ Add folder adds the folder the picker returns, and it scans', async () => {
      const row = await pickAndAdd(ctx, team)
      const done = await settledRow(ctx, row.id, 'the fixture scan to settle', wait)
      ctx.info('added', `${done.runner}, ${done.files} files, ${done.size}, ${done.range}, last scan ${done.lastScan}, label "${done.label}"`)
      return done
    })

    await ctx.step('malformed lines show the warning badge with the count', async () => {
      const s = await readScreen(ctx)
      const row = s.rows.find((r) => r.id === added.id)
      if (row?.status !== '2 malformed lines' || row.tone !== 'warning') throw new Error(`The badge reads "${row?.status ?? ''}" (${row?.tone ?? ''})`)
      if (row.color !== s.warnColor) throw new Error(`The warning badge is ${row.color}, not ${s.warnColor}`)
      ctx.info('badge', `"${row.status}" in ${row.color}`)
      ctx.info('still', await ctx.screenshot('sources-edit-added'))
    })

    await ctx.step('the label edits in place: Esc cancels, Enter commits', async () => {
      const tr = rowLocator(ctx, added.id)
      const field = tr.getByRole('textbox', { name: 'Label' })
      await tr.getByRole('button', { name: `Edit label for ${added.path}` }).click()
      await field.waitFor()
      await field.fill('not-this-one')
      await field.press('Escape')
      await field.waitFor({ state: 'detached' })
      const kept = await rowOf(ctx, added.id)
      if (kept?.label !== added.label) throw new Error(`Esc left the label "${kept?.label ?? ''}"`)

      await tr.getByRole('button', { name: `Edit label for ${added.path}` }).click()
      await field.waitFor()
      await field.fill(RENAMED)
      ctx.info('editing', await ctx.screenshot('sources-edit-relabel'))
      const t0 = Date.now()
      await field.press('Enter')
      await until('the new label on the row', 10, async () => ((await rowOf(ctx, added.id))?.label === RENAMED ? true : undefined))
      ctx.timing('Enter to new label', Date.now() - t0)
      await until('config/sources.json to keep the label', wait, () => {
        try {
          return Promise.resolve(readFileSync(join(ctx.profile, 'config', 'sources.json'), 'utf8').includes(`"${RENAMED}"`) ? true : undefined)
        } catch {
          return Promise.resolve(undefined)
        }
      })
      ctx.info('relabel', `"${added.label}" -> "${RENAMED}", saved in config/sources.json; Esc kept the old label`)
    })

    await ctx.step('the row rescan shows scanning… and returns to its status', async () => {
      const from = (await statusLog(ctx)).length
      const tr = rowLocator(ctx, added.id)
      await tr.hover()
      const t0 = Date.now()
      await tr.getByRole('button', { name: `Rescan ${added.path}` }).click()
      await until('scanning… on the row', 30, async () =>
        (await statusLog(ctx, from)).some((e) => e.id === added.id && e.text.startsWith('scanning…')) ? true : undefined,
      )
      const done = await settledRow(ctx, added.id, 'the row rescan to settle', wait)
      ctx.timing('click to settled', Date.now() - t0)
      const texts = (await statusLog(ctx, from)).filter((e) => e.id === added.id).map((e) => e.text)
      if (done.status !== '2 malformed lines') throw new Error(`After the rescan the badge reads "${done.status}"`)
      ctx.info('rescan', texts.join(' -> '))
    })

    await ctx.step('a deleted folder shows folder missing in red', async () => {
      const row = await pickAndAdd(ctx, old)
      await settledRow(ctx, row.id, 'old-export to scan', wait)
      rmSync(old, { recursive: true, force: true })
      if (existsSync(old)) throw new Error('old-export could not be deleted')
      const from = (await statusLog(ctx)).length
      const tr = rowLocator(ctx, row.id)
      await tr.hover()
      await tr.getByRole('button', { name: `Rescan ${row.path}` }).click()
      const missing = await until('folder missing on the row', wait, async () => {
        const s = await readScreen(ctx)
        const r = s.rows.find((x) => x.id === row.id)
        return r !== undefined && r.state === 'error' ? { row: r, bad: s.badColor } : undefined
      })
      if (missing.row.status !== 'folder missing' || missing.row.color !== missing.bad) {
        throw new Error(`The badge reads "${missing.row.status}" in ${missing.row.color}`)
      }
      const texts = (await statusLog(ctx, from)).filter((e) => e.id === row.id).map((e) => e.text)
      ctx.info('missing', `${texts.join(' -> ')}, in ${missing.row.color}`)
      ctx.info('still', await ctx.screenshot('sources-edit-missing'))
      await removeThroughDialog(ctx, missing.row, '')
    })

    await ctx.step('remove through the confirm dialog: Cancel keeps the row, Remove drops it, the folder stays', async () => {
      const row = await rowOf(ctx, added.id)
      if (row === undefined) throw new Error('The fixture row is gone before the remove')
      await removeThroughDialog(ctx, row, 'sources-edit-remove-dialog')
      const s = await readScreen(ctx)
      if (!settled(s, 3)) throw new Error(`After the removes the screen shows ${String(s.rows.length)} rows`)
      const left = readdirSync(team, { recursive: true }).length
      if (left !== fixtureFiles || !statSync(team).isDirectory()) throw new Error(`The fixture folder changed: ${String(fixtureFiles)} entries before, ${String(left)} after`)
      ctx.info('removed', `both fixture rows gone; ${String(s.rows.length)} rows left; ${FIXTURE_LABEL} untouched (${String(left)} entries)`)
    })
  },
})
