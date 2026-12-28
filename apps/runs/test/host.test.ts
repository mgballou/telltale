import { absPath } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import {
  AppScanHost,
  decodeAgyRead,
  decodeGitBatch,
  decodeWslSources,
  hostOfRoot,
  HostReplyError,
  wslSources,
} from '../src/reader/host'
import type { Invoke, SourceHost, WslSource } from '../src/reader/host'
import { RoutedScanHost } from '../src/reader/tauri-services'

// Fictional paths only.
const ORCHARD = absPath('/home/ada/projects/orchard')
const ORCHARD_TREE = absPath('/home/ada/projects/.worktrees/orchard-docs')
const NOTES = absPath('/home/ada/notes')
const ORCHARD_GIT = '/home/ada/projects/orchard/.git'
const WSL: SourceHost = { kind: 'wsl', distro: 'Ubuntu', home: '/home/ada' }

interface Call {
  readonly command: string
  readonly args: Record<string, unknown> | undefined
}

/** A stand-in for Tauri's `invoke` that answers git from a table and records each call. */
function fakeInvoke(table: Readonly<Record<string, string | null>>, fail = false): { invoke: Invoke; calls: Call[] } {
  const calls: Call[] = []
  const invoke: Invoke = (command, args) => {
    calls.push({ command, args })
    if (fail) return Promise.reject(new Error('wsl.exe could not start'))
    if (command === 'git_common_dirs') {
      const cwds = args?.['cwds']
      if (!Array.isArray(cwds)) return Promise.reject(new Error('no cwds'))
      return Promise.resolve({ dirs: cwds.map((cwd: unknown) => table[String(cwd)] ?? null), elapsedMs: 12.5 })
    }
    return Promise.reject(new Error(`unknown command ${command}`))
  }
  return { invoke, calls }
}

describe('AppScanHost.gitCommonDir', () => {
  it('sends calls made together as one batch, each cwd once', async () => {
    const { invoke, calls } = fakeInvoke({ [ORCHARD]: ORCHARD_GIT, [ORCHARD_TREE]: ORCHARD_GIT })
    const host = new AppScanHost(WSL, invoke)
    const answers = await Promise.all([
      host.gitCommonDir(ORCHARD),
      host.gitCommonDir(ORCHARD_TREE),
      host.gitCommonDir(NOTES),
      host.gitCommonDir(ORCHARD),
    ])
    expect(answers).toEqual([ORCHARD_GIT, ORCHARD_GIT, null, ORCHARD_GIT])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      command: 'git_common_dirs',
      args: { source: WSL, cwds: [ORCHARD, ORCHARD_TREE, NOTES] },
    })
  })

  it('remembers answers, including a folder that is not a repository', async () => {
    const { invoke, calls } = fakeInvoke({ [ORCHARD]: ORCHARD_GIT })
    const host = new AppScanHost(WSL, invoke)
    await host.gitCommonDirs([ORCHARD, NOTES])
    expect(await host.gitCommonDirs([NOTES, ORCHARD])).toEqual([null, ORCHARD_GIT])
    expect(calls).toHaveLength(1)
  })

  it('keeps the answers beside a folder git could not be asked about, and asks that one again', async () => {
    const asked: unknown[] = []
    const host = new AppScanHost(WSL, (_command, args) => {
      asked.push(args?.['cwds'])
      const cwds = args?.['cwds'] as readonly string[]
      return Promise.resolve({ dirs: cwds.map((cwd) => (cwd === NOTES ? false : ORCHARD_GIT)), elapsedMs: 1 })
    })
    const [repo, unasked] = await Promise.allSettled([host.gitCommonDir(ORCHARD), host.gitCommonDir(NOTES)])
    expect(repo).toEqual({ status: 'fulfilled', value: ORCHARD_GIT })
    expect(unasked.status).toBe('rejected')
    expect(await host.gitCommonDir(ORCHARD)).toBe(ORCHARD_GIT)
    await expect(host.gitCommonDir(NOTES)).rejects.toThrow('git could not be asked')
    expect(asked).toEqual([[ORCHARD, NOTES], [NOTES]])
  })

  it('rejects when the host fails, and asks again next time', async () => {
    const failing = fakeInvoke({}, true)
    const host = new AppScanHost(WSL, failing.invoke)
    await expect(host.gitCommonDir(ORCHARD)).rejects.toThrow('wsl.exe could not start')
    await expect(host.gitCommonDir(ORCHARD)).rejects.toThrow('wsl.exe could not start')
    expect(failing.calls).toHaveLength(2)
  })

  it('rejects when git cannot start', async () => {
    const invoke: Invoke = () => Promise.reject(new Error('git is not installed or not on PATH: could not start git'))
    await expect(new AppScanHost({ kind: 'windows' }, invoke).gitCommonDir(ORCHARD)).rejects.toThrow('could not start git')
  })

  it('rejects a reply with the wrong number of answers', async () => {
    const invoke: Invoke = () => Promise.resolve({ dirs: [ORCHARD_GIT, ORCHARD_GIT], elapsedMs: 1 })
    const host = new AppScanHost(WSL, invoke)
    await expect(host.gitCommonDir(ORCHARD)).rejects.toThrow(HostReplyError)
  })
})

describe('RoutedScanHost', () => {
  const SHARE = '\\\\wsl.localhost\\Ubuntu\\home\\ada\\.codex\\sessions'
  const WINDOWS_DIR = absPath('C:\\Users\\ada\\orchard')
  /** Rust with git on both sides, `distros` as `wsl_sources` gives them, and `reader_stat` finding `there`. */
  const rust = (distros: () => unknown, database = 'read', there: unknown = null): Invoke => (command, args) => {
    if (command === 'wsl_sources') return Promise.resolve().then(distros)
    if (command === 'agy_summaries') return Promise.resolve({ ...agyReply, database, rows: [] })
    if (command === 'reader_stat') return Promise.resolve(there)
    const cwds = args?.['cwds']
    return Promise.resolve({ dirs: Array.isArray(cwds) ? cwds.map((c: unknown) => `${String(c)}/.git`) : [], elapsedMs: 1 })
  }

  it('tells a WSL folder nobody could be asked about from one with no repository, and still answers for Windows', async () => {
    let distros: unknown = [{ ...wslReply[0], home: null, running: false }]
    const host = new RoutedScanHost(() => [SHARE], rust(() => distros))
    const [posix, windows] = [absPath(`${ORCHARD}/.git`), absPath(`${WINDOWS_DIR}/.git`)]
    expect(await host.gitCommonDirs([ORCHARD, WINDOWS_DIR])).toEqual([false, windows])
    // The distro is up by the next scan.
    distros = wslReply
    expect(await host.gitCommonDirs([ORCHARD, WINDOWS_DIR])).toEqual([posix, windows])

    const broken = new RoutedScanHost(() => [SHARE], rust(() => { throw new Error('wsl.exe hung') }))
    expect(await broken.gitCommonDirs([ORCHARD])).toEqual([false])
    // With no source in WSL there is nobody to ask yet, which is not "no repository".
    expect(await new RoutedScanHost(() => ['C:\\logs'], rust(() => wslReply)).gitCommonDirs([ORCHARD])).toEqual([false])
  })

  it('takes a missing Antigravity database as no rows only when the file is not there', async () => {
    const root = absPath('C:\\Users\\ada\\.gemini\\antigravity-cli')
    expect(await new RoutedScanHost(() => [], rust(() => [], 'missing')).agySummaries(root)).toEqual([])
    const there = { sizeBytes: 4096, mtimeMs: 1, isDirectory: false }
    await expect(new RoutedScanHost(() => [], rust(() => [], 'missing', there)).agySummaries(root)).rejects.toThrow('could not be read')
  })
})

describe('RoutedScanHost on a Mac', () => {
  const ROOT = '/Users/ada/.claude/projects'
  const MAC_REPO = absPath('/Users/ada/projects/orchard')
  const WINDOWS_DIR = absPath('C:\\Users\\ada\\orchard')

  it('asks this computer about its own folders, never WSL, and says a Windows folder cannot be asked about', async () => {
    const { invoke, calls } = fakeInvoke({ [MAC_REPO]: `${MAC_REPO}/.git` })
    const host = new RoutedScanHost(() => [ROOT], invoke)
    expect(await host.gitCommonDirs([MAC_REPO, NOTES, WINDOWS_DIR])).toEqual([`${MAC_REPO}/.git`, null, 'unsupported'])
    expect(calls).toEqual([{ command: 'git_common_dirs', args: { source: { kind: 'local' }, cwds: [MAC_REPO, NOTES] } }])
  })

  it('leaves a folder unanswered when git could not run', async () => {
    const { invoke } = fakeInvoke({}, true)
    expect(await new RoutedScanHost(() => [ROOT], invoke).gitCommonDirs([MAC_REPO])).toEqual([false])
  })
})

describe('decodeGitBatch', () => {
  it('accepts absolute paths and explicit nulls only', () => {
    expect(decodeGitBatch({ dirs: [ORCHARD_GIT, null], elapsedMs: 3 }, 2)).toEqual({
      dirs: [ORCHARD_GIT, null],
      elapsedMs: 3,
    })
    for (const invalid of ['relative/.git', 7]) {
      expect(() => decodeGitBatch({ dirs: [invalid], elapsedMs: 3 }, 1)).toThrow(HostReplyError)
    }
    expect(() => decodeGitBatch({ dirs: 'no' }, 1)).toThrow(HostReplyError)
  })
})

const agyReply = {
  database: 'read',
  rows: [
    {
      conversationId: 'c-top',
      workspaceUris: ['file:///home/ada/projects/orchard'],
      parentConversationId: '',
      nestingDepth: 0,
      agentName: '',
    },
    { conversationId: '', workspaceUris: [], parentConversationId: '', nestingDepth: 0, agentName: '' },
  ],
  reason: null,
  copiedBytes: 4096,
  copyMs: 40,
  queryMs: 2,
  skippedRows: 1,
}

describe('AppScanHost.agySummaries', () => {
  it('returns the rows and keeps the copy timing', async () => {
    const calls: Call[] = []
    const invoke: Invoke = (command, args) => {
      calls.push({ command, args })
      return Promise.resolve(agyReply)
    }
    const host = new AppScanHost(WSL, invoke)
    const root = absPath('\\\\wsl.localhost\\Ubuntu\\home\\ada\\.gemini\\antigravity-cli')
    const rows = await host.agySummaries(root)
    expect(rows.map((r) => r.conversationId)).toEqual(['c-top'])
    expect(calls).toEqual([{ command: 'agy_summaries', args: { root } }])
    expect(host.lastAgyRead).toMatchObject({ database: 'read', copyMs: 40, copiedBytes: 4096, skippedRows: 2 })
  })

  it('returns [] for a missing database, and rejects for an unreadable one or a failed command', async () => {
    const missing = new AppScanHost(WSL, () =>
      Promise.resolve({ ...agyReply, database: 'missing', rows: [], copiedBytes: 0 }),
    )
    expect(await missing.agySummaries(absPath('/home/ada/.gemini/antigravity-cli'))).toEqual([])
    expect(missing.lastAgyRead?.database).toBe('missing')

    const unreadable = new AppScanHost(WSL, () => Promise.resolve({ ...agyReply, database: 'unreadable', rows: [], reason: 'could not copy the database' }))
    await expect(unreadable.agySummaries(absPath('/home/ada/.gemini/antigravity-cli'))).rejects.toThrow('could not copy the database')

    const failed = new AppScanHost(WSL, () => Promise.reject(new Error('boom')))
    await expect(failed.agySummaries(absPath('/home/ada/.gemini/antigravity-cli'))).rejects.toThrow('no usable reply')
    await expect(failed.agySummaries(absPath('/home/ada/.gemini/antigravity-cli'))).rejects.toThrow('could not be read')
    expect(failed.lastAgyRead).toBeNull()

    const locked = new AppScanHost(WSL, () => Promise.resolve({ ...agyReply, database: 'unreadable', rows: [], reason: 'locked' }))
    await expect(locked.agySummaries(absPath('/home/ada/.gemini/antigravity-cli'))).rejects.toThrow('could not be read')
  })

  it('refuses a reply with an unknown database state', () => {
    expect(() => decodeAgyRead({ ...agyReply, database: 'maybe' })).toThrow(HostReplyError)
  })
})

const wslReply = [
  {
    distro: 'Ubuntu',
    home: '/home/ada',
    isDefault: true,
    running: true,
    roots: [
      { runner: 'claude_code', path: '\\\\wsl.localhost\\Ubuntu\\home\\ada\\.claude\\projects', exists: true },
      { runner: 'codex', path: '\\\\wsl.localhost\\Ubuntu\\home\\ada\\.codex\\sessions', exists: true },
      { runner: 'agy', path: '\\\\wsl.localhost\\Ubuntu\\home\\ada\\.gemini\\antigravity-cli', exists: false },
    ],
  },
  { distro: 'docker-desktop', home: null, isDefault: false, running: false, roots: [] },
]

describe('wslSources and hostOfRoot', () => {
  it('reads the distros and their default roots', async () => {
    const sources = await wslSources(() => Promise.resolve(wslReply))
    expect(sources.map((s) => [s.distro, s.home, s.roots.length])).toEqual([
      ['Ubuntu', '/home/ada', 3],
      ['docker-desktop', null, 0],
    ])
    expect(() => decodeWslSources([{ ...wslReply[0], roots: [{ runner: 'x', path: '/a', exists: true }] }])).toThrow(
      HostReplyError,
    )
  })

  it('maps a source root to its host', () => {
    const sources: readonly WslSource[] = decodeWslSources(wslReply)
    const claude = sources[0]?.roots[0]?.path
    if (claude === undefined) throw new Error('the reply lost its first root')
    expect(hostOfRoot(claude, sources)).toEqual(WSL)
    expect(hostOfRoot(absPath('//wsl$/ubuntu/home/ada/.codex/sessions'), sources)).toEqual(WSL)
    expect(hostOfRoot(absPath('C:\\Users\\ada\\.claude\\projects'), sources)).toEqual({ kind: 'windows' })
    expect(hostOfRoot(absPath('/Users/ada/.claude/projects'), sources)).toEqual({ kind: 'local' })
    expect(hostOfRoot(absPath('\\\\wsl.localhost\\docker-desktop\\root'), sources)).toBeNull()
    expect(hostOfRoot(absPath('\\\\wsl.localhost\\Fedora\\home\\ada'), sources)).toBeNull()
  })
})
