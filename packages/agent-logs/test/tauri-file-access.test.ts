import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { readClaudeHeadFile } from '../src/claude-head.js'
import { readCodexHeadFile } from '../src/codex-head.js'
import { FileAccessError } from '../src/errors.js'
import type { FileAccess } from '../src/file-access.js'
import { nodeFileAccess } from '../src/node/file-access-node.js'
import { absPath, joinPath } from '../src/primitives.js'
import type { AbsPath } from '../src/primitives.js'
import {
  isScopeRefusal,
  reasonOfPluginError,
  SEEK_START,
  tauriFileAccess,
} from '../src/tauri/index.js'
import type { TauriDirEntry, TauriFileHandle, TauriFileInfo, TauriFsSubset } from '../src/tauri/index.js'
import { fakeTauriFs } from './tauri-fs-fake.js'

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'head')
const tempDirs: string[] = []

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-logs-tauri-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (thrown) {
    if (thrown instanceof FileAccessError) return thrown.reason
    throw thrown
  }
  return 'resolved'
}

/* ------------------------------------------------ the plugin's own texts -- */

describe('reasonOfPluginError sorts the texts tauri-plugin-fs 2.7 and Tauri 2.13 send', () => {
  const cases: readonly (readonly [string, string])[] = [
    // The scope refused the path (release build, then debug build).
    ['forbidden path: \\\\wsl.localhost\\Ubuntu\\etc\\hostname', 'permission-denied'],
    [
      'forbidden path: C:\\Windows\\win.ini, maybe it is not allowed on the scope for `allow-stat` permission in your capability file',
      'permission-denied',
    ],
    // A path that climbs with `..`.
    ['failed to deserialize path: Unsafe PathBuf: path contains parent directory', 'permission-denied'],
    // No capability grants the command.
    ['fs.write_file not allowed. Permissions associated with this command: fs:allow-write-file', 'permission-denied'],
    // Windows I/O.
    ['failed to get metadata of path: C:\\x\\gone.jsonl with error: The system cannot find the file specified. (os error 2)', 'not-found'],
    ['failed to read directory at path: C:\\x\\gone with error: The system cannot find the path specified. (os error 3)', 'not-found'],
    ['failed to open file at path: C:\\x with error: Access is denied. (os error 5)', 'permission-denied'],
    ['failed to read directory at path: C:\\x\\a.txt with error: The directory name is invalid. (os error 267)', 'not-a-directory'],
    ['failed to read directory at path: \\\\wsl.localhost\\Gone\\x with error: The network name cannot be found. (os error 67)', 'not-found'],
    // POSIX I/O.
    ['failed to get metadata of path: /x/gone with error: No such file or directory (os error 2)', 'not-found'],
    ['failed to open file at path: /x/secret with error: Permission denied (os error 13)', 'permission-denied'],
    ['failed to read directory at path: /x/a.txt with error: Not a directory (os error 20)', 'not-a-directory'],
    ['failed to read bytes from file with error: Is a directory (os error 21)', 'not-a-file'],
    ['failed to read bytes from file with error: Input/output error (os error 5)', 'io'],
    ['plugin:fs|stat not allowed on window "main", webview "main", URL: http://tauri.localhost/', 'permission-denied'],
    // A refusal's words inside a path do not make an I/O error a refusal.
    ['failed to get metadata of path: /x/not allowed. forbidden path: /y with error: No such file or directory (os error 2)', 'not-found'],
    // Anything else.
    ['resource id 7 is invalid', 'io'],
  ]

  it.each(cases)('%s', (text, reason) => {
    expect(reasonOfPluginError(text)).toBe(reason)
    expect(reasonOfPluginError(new Error(text))).toBe(reason)
  })

  it('tells a scope refusal from an OS refusal', () => {
    expect(isScopeRefusal('forbidden path: /etc/hostname')).toBe(true)
    expect(isScopeRefusal('failed to open file at path: C:\\x with error: Access is denied. (os error 5)')).toBe(false)
  })
})

/* --------------------------------------------------------------- scope -- */

describe('a read outside every source folder', () => {
  it('fails with permission-denied for stat, list and readRange', async () => {
    const root = await tempRoot()
    const source = join(root, 'source')
    const outside = join(root, 'outside')
    await mkdir(source)
    await mkdir(outside)
    await writeFile(join(source, 'in.jsonl'), '{}\n')
    await writeFile(join(outside, 'out.jsonl'), '{}\n')

    const files = tauriFileAccess(fakeTauriFs({ scope: [source] }))
    const out = absPath(join(outside, 'out.jsonl'))

    await expect(files.stat(out)).rejects.toMatchObject({ kind: 'file-access', reason: 'permission-denied', path: out })
    await expect(files.list(absPath(outside))).rejects.toMatchObject({ reason: 'permission-denied' })
    await expect(files.readRange(out, 0, 10)).rejects.toMatchObject({ reason: 'permission-denied' })
    await expect(files.readRange(out, 0, 0)).rejects.toMatchObject({ reason: 'permission-denied' })
    // `..` that climbs out of the source is outside too.
    expect(await reasonOf(files.stat(absPath(join(source, '..', 'outside', 'out.jsonl'))))).toBe('permission-denied')

    expect(await files.stat(absPath(join(source, 'in.jsonl')))).not.toBeNull()
    expect(await files.stat(absPath(join(source, 'missing.jsonl')))).toBeNull()
  })

  it('becomes readable once the folder joins the scope, with no new adapter', async () => {
    const root = await tempRoot()
    const later = join(root, 'later')
    await mkdir(later)
    await writeFile(join(later, 'a.jsonl'), 'abc\n')

    const fs = fakeTauriFs({ scope: [] })
    const files = tauriFileAccess(fs)
    const path = absPath(join(later, 'a.jsonl'))
    expect(await reasonOf(files.readRange(path, 0, 4))).toBe('permission-denied')

    fs.allow(later)
    expect(new TextDecoder().decode(await files.readRange(path, 0, 4))).toBe('abc\n')
  })
})

/* ------------------------------------------------------ Windows answers -- */

describe('Windows answers map to the same reasons as the Node adapter', () => {
  it('stat, list and readRange', async () => {
    const root = await tempRoot()
    await writeFile(join(root, 'a.txt'), 'abcdefghij')
    await mkdir(join(root, 'folder'))
    const files = tauriFileAccess(fakeTauriFs({ style: 'windows' }))
    const file = absPath(join(root, 'a.txt'))
    const folder = absPath(join(root, 'folder'))

    expect(await files.stat(absPath(join(root, 'missing.txt')))).toBeNull()
    expect(await files.stat(absPath(join(root, 'a.txt', 'under')))).toBeNull()
    expect(await reasonOf(files.list(absPath(join(root, 'nope'))))).toBe('not-found')
    expect(await reasonOf(files.list(file))).toBe('not-a-directory')
    // Windows will not open a folder ("Access is denied"); the adapter checks and says "not a file".
    expect(await reasonOf(files.readRange(folder, 0, 10))).toBe('not-a-file')
    expect(await reasonOf(files.readRange(absPath(join(root, 'missing.txt')), 0, 10))).toBe('not-found')
    expect(new TextDecoder().decode(await files.readRange(file, 3, 4))).toBe('defg')
  })
})

/* ------------------------------------------------ calls the adapter makes -- */

interface Scripted {
  readonly fs: TauriFsSubset
  readonly calls: string[]
}

function scriptedFs(content: Uint8Array, readError?: string): Scripted {
  const calls: string[] = []
  const handle = (): TauriFileHandle => {
    let position = 0
    return {
      read(buffer) {
        calls.push(`read ${String(buffer.byteLength)}`)
        if (readError !== undefined) return Promise.reject(new Error(readError))
        const slice = content.subarray(position, position + Math.min(buffer.byteLength, 3))
        buffer.set(slice)
        position += slice.length
        return Promise.resolve(slice.length === 0 ? null : slice.length)
      },
      seek(offset, whence) {
        calls.push(`seek ${String(offset)} ${String(whence)}`)
        position = offset
        return Promise.resolve(offset)
      },
      close() {
        calls.push('close')
        return Promise.resolve()
      },
    }
  }
  const fs: TauriFsSubset = {
    stat(path): Promise<TauriFileInfo> {
      calls.push(`stat ${path}`)
      return Promise.resolve({ isDirectory: path.endsWith('dir-link'), size: content.length, mtime: null })
    },
    readDir(path): Promise<readonly TauriDirEntry[]> {
      calls.push(`readDir ${path}`)
      return Promise.resolve([
        { name: 'a.jsonl', isDirectory: false, isSymlink: false },
        { name: 'sub', isDirectory: true, isSymlink: false },
        { name: 'dir-link', isDirectory: false, isSymlink: true },
      ])
    },
    open(path, options) {
      calls.push(`open ${path} read=${String(options.read)}`)
      return Promise.resolve(handle())
    },
  }
  return { fs, calls }
}

describe('the calls tauriFileAccess makes', () => {
  const UNC = absPath('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude\\projects')
  const bytes = new TextEncoder().encode('0123456789')

  it('passes a \\\\wsl.localhost path to the plugin as given, and joins children with backslashes', async () => {
    const { fs, calls } = scriptedFs(bytes)
    const entries = await tauriFileAccess(fs).list(UNC)
    expect(entries).toEqual([
      { name: 'a.jsonl', isDirectory: false },
      { name: 'sub', isDirectory: true },
      { name: 'dir-link', isDirectory: true },
    ])
    expect(calls).toEqual([`readDir ${UNC}`, `stat ${UNC}\\dir-link`])
  })

  it('reads from the start with no seek, loops over short reads, and closes', async () => {
    const { fs, calls } = scriptedFs(bytes)
    const path = joinPath(UNC, 'a.jsonl')
    const got = await tauriFileAccess(fs).readRange(path, 0, 8)
    expect(new TextDecoder().decode(got)).toBe('01234567')
    expect(calls).toEqual([`open ${path} read=true`, 'read 8', 'read 5', 'read 2', 'close'])
  })

  it('seeks from the start for a later offset and stops at end of file', async () => {
    const { fs, calls } = scriptedFs(bytes)
    const got = await tauriFileAccess(fs).readRange(absPath('C:\\logs\\a.jsonl'), 7, 10)
    expect(new TextDecoder().decode(got)).toBe('789')
    expect(calls).toEqual(['open C:\\logs\\a.jsonl read=true', `seek 7 ${String(SEEK_START)}`, 'read 10', 'read 7', 'close'])
  })

  it('closes the handle when a read fails, and names the path', async () => {
    const { fs, calls } = scriptedFs(bytes, 'failed to read bytes from file with error: Input/output error (os error 5)')
    const path = absPath('/logs/a.jsonl')
    await expect(tauriFileAccess(fs).readRange(path, 0, 4)).rejects.toMatchObject({ reason: 'io', path })
    expect(calls.at(-1)).toBe('close')
  })

  it('reports a missing mtime as 0 and keeps a present one in milliseconds', async () => {
    const { fs } = scriptedFs(bytes)
    expect((await tauriFileAccess(fs).stat(absPath('/logs/a.jsonl')))?.mtimeMs).toBe(0)

    const timed: TauriFsSubset = {
      ...fs,
      stat: () => Promise.resolve({ isDirectory: false, size: 3, mtime: new Date(1_700_000_000_124) }),
    }
    expect(await tauriFileAccess(timed).stat(absPath('/logs/a.jsonl'))).toEqual({
      sizeBytes: 3,
      mtimeMs: 1_700_000_000_124,
      isDirectory: false,
    })
  })

  it('refuses a bad offset or length before calling the plugin', async () => {
    const { fs, calls } = scriptedFs(bytes)
    const files = tauriFileAccess(fs)
    await expect(files.readRange(absPath('/logs/a.jsonl'), -1, 4)).rejects.toMatchObject({ kind: 'invalid-quantity' })
    await expect(files.readRange(absPath('/logs/a.jsonl'), 0, 1.5)).rejects.toMatchObject({ kind: 'invalid-quantity' })
    expect(calls).toEqual([])
  })
})

/* ------------------------------------------- heads, as the app reads them -- */

async function walk(files: FileAccess, dir: AbsPath, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await files.list(dir)) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory) out.push(...(await walk(files, joinPath(dir, entry.name), rel)))
    else out.push(rel)
  }
  return out.sort()
}

describe('heads read through the Tauri adapter match the Node adapter', () => {
  it('over the head fixtures, with the scope opened to those folders only', async () => {
    const claudeRoot = absPath(join(FIXTURES, 'claude-projects'))
    const codexRoot = absPath(join(FIXTURES, 'codex-sessions'))
    const fs = fakeTauriFs({ scope: [claudeRoot, codexRoot], style: 'posix' })
    const viaTauri = tauriFileAccess(fs)
    const viaNode = nodeFileAccess()

    const claudeFiles = (await walk(viaTauri, claudeRoot)).filter((rel) => rel.endsWith('.jsonl'))
    expect(claudeFiles).toEqual((await walk(viaNode, claudeRoot)).filter((rel) => rel.endsWith('.jsonl')))
    expect(claudeFiles.length).toBeGreaterThan(0)
    for (const rel of claudeFiles) {
      expect(await readClaudeHeadFile(viaTauri, claudeRoot, rel)).toEqual(await readClaudeHeadFile(viaNode, claudeRoot, rel))
    }

    const codexFiles = await walk(viaTauri, codexRoot)
    expect(codexFiles.length).toBeGreaterThan(0)
    for (const rel of codexFiles) {
      const path = joinPath(codexRoot, rel)
      expect(await readCodexHeadFile(viaTauri, path)).toEqual(await readCodexHeadFile(viaNode, path))
    }
    expect(fs.openHandles()).toBe(0)
  })

  it('follows a symlinked folder inside a source, as the Node adapter does', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'real'))
    await writeFile(join(root, 'real', 'a.jsonl'), '{}\n')
    await symlink(join(root, 'real'), join(root, 'linked'))
    const listed = await tauriFileAccess(fakeTauriFs({ scope: [root] })).list(absPath(root))
    expect([...listed].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'linked', isDirectory: true },
      { name: 'real', isDirectory: true },
    ])
  })
  it('says when a link could not be followed, but not when it leads nowhere, in both adapters', async () => {
    const root = await tempRoot()
    await symlink(join(root, 'gone'), join(root, 'broken'))
    // A name too long to look up fails for a reason other than "nothing there", even for root.
    await symlink('x'.repeat(300), join(root, 'unreached'))
    const expected = [
      { name: 'broken', isDirectory: false },
      { name: 'unreached', isDirectory: false, unresolved: true },
    ]
    for (const files of [nodeFileAccess(), tauriFileAccess(fakeTauriFs({ scope: [root] }))]) {
      const listed = await files.list(absPath(root))
      expect([...listed].sort((a, b) => a.name.localeCompare(b.name))).toEqual(expected)
    }
    await symlink(join(root, 'loop'), join(root, 'loop'))
    expect(await nodeFileAccess().list(absPath(root))).toContainEqual({ name: 'loop', isDirectory: false })
  })
})
