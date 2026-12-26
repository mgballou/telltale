import { spawnSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { outsideConnections } from '../tcp-watch.ts'

// The watch script runs as written, in a real PowerShell, with its two Windows queries replaced.
const SHELLS = ['pwsh', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', 'powershell.exe']

/** Under load WSL can fail to start a Windows program; try again, as the app-check host does. */
function start(name: string, script: string) {
  const once = () => spawnSync(name, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
  let result = once()
  for (let tries = 1; tries < 4 && String(result.stderr).includes('UtilAcceptVsock'); tries += 1) result = once()
  return result
}

// Skip only where there is no PowerShell at all. One that is there and fails to start fails the test.
const shell = SHELLS.find((name) => start(name, 'exit 0').error === undefined)

const PROCESSES = 'function Get-CimInstance { [pscustomobject]@{ ProcessId = 101; ParentProcessId = 100 } }'
const connections = (body: string): string => `function Get-NetTCPConnection { [CmdletBinding()] param() ${body} }`
const connection = (address: string): string => `[pscustomobject]@{ OwningProcess = 101; RemoteAddress = '${address}'; RemotePort = 443 }`

function watch(tcp: string): string[] {
  return outsideConnections(100, 2, (script) => start(shell ?? '', `${PROCESSES}\n${tcp}\n${script}`))
}

describe.skipIf(shell === undefined)('the TCP watch', { timeout: 120_000 }, () => {
  it('passes a sample that holds only connections on this PC', () => {
    expect(watch(connections(connection('127.0.0.1')))).toEqual([])
  })

  it('names a connection off the PC', () => {
    expect(watch(connections(connection('203.0.113.7')))).toEqual(['203.0.113.7:443'])
  })

  it('fails when the TCP query fails, which would else read as no connections', () => {
    expect(() => watch(connections("Write-Error 'query refused'"))).toThrow('query refused')
  })
})
