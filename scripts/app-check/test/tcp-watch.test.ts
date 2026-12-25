import { spawnSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { outsideConnections } from '../tcp-watch.ts'

// The watch script runs as written, in a real PowerShell, with its two Windows queries replaced.
const SHELLS = ['pwsh', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', 'powershell.exe']
const shell = SHELLS.find((name) => spawnSync(name, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status === 0)

const PROCESSES = 'function Get-CimInstance { [pscustomobject]@{ ProcessId = 101; ParentProcessId = 100 } }'
const connections = (body: string): string => `function Get-NetTCPConnection { [CmdletBinding()] param() ${body} }`
const connection = (address: string): string => `[pscustomobject]@{ OwningProcess = 101; RemoteAddress = '${address}'; RemotePort = 443 }`

function watch(tcp: string): string[] {
  return outsideConnections(100, 2, (script) => spawnSync(shell ?? '', ['-NoProfile', '-NonInteractive', '-Command', `${PROCESSES}\n${tcp}\n${script}`], { encoding: 'utf8' }))
}

describe.skipIf(shell === undefined)('the TCP watch', { timeout: 60_000 }, () => {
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
