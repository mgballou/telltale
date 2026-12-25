// Watches the TCP connections of the app and every process it starts.

import { spawnSync } from 'node:child_process'

export type RunPowerShell = (script: string) => { readonly status: number | null; readonly stdout: string; readonly stderr: string }

const windowsPowerShell: RunPowerShell = (script) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })

/** TCP connections leaving the PC, held by the app or a process it started, sampled over `seconds`. */
export function outsideConnections(pid: number, seconds: number, run: RunPowerShell = windowsPowerShell): string[] {
  // A query that fails must stop the watch: with its error passed over, it reads as no connections.
  const script = `
$ErrorActionPreference = 'Stop'
$seen = @{}
$end = (Get-Date).AddSeconds(${String(seconds)})
while ((Get-Date) -lt $end) {
  $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId
  $ids = @(${String(pid)})
  do { $more = @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $ids += $more } while ($more.Count -gt 0)
  Get-NetTCPConnection -ErrorAction Stop | Where-Object { $ids -contains $_.OwningProcess -and $_.RemoteAddress -notin '127.0.0.1','::1','0.0.0.0','::' } | ForEach-Object { $seen["$($_.RemoteAddress):$($_.RemotePort)"] = 1 }
  Start-Sleep -Milliseconds 250
}
"watched $($ids.Count)"
$seen.Keys`
  const result = run(script)
  const lines = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  const watched = Number(/^watched (\d+)$/.exec(lines[0] ?? '')?.[1])
  // The webview runs in processes of its own, so a watch of one process saw only half the app.
  if (result.status !== 0 || !(watched > 1)) throw new Error(`Could not watch the app's processes: ${result.stderr.trim() || lines.join(' ')}`)
  return lines.slice(1)
}
