// The WSL reader: its path mapping, one job over the package's
// fictional fixture runs, the bundled command as `wsl.exe` starts it, and the app taking its
// index in through the worker's own code, with WSL answering and then not.
//
// The fixtures sit in a temp folder on this Linux disk, named to the app as
// `\\wsl.localhost\Test\<that folder>`, exactly as the app names a WSL source. The window's
// `wsl_reader_scan` is a stand-in that runs the same `runJob` in this process; the command
// test runs the real bundle under Node.

import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, CopyStore, copyPlanOf, instant, PRICES_VERSION, SCAN_INDEX_FORMAT, scanIndexSnapshotOf } from 'agent-logs'
import type { AbsPath, AgySummaryRow, ScanHost } from 'agent-logs'
import { nodeFileAccess, nodeStorageDisk } from 'agent-logs/node'
import { build } from 'esbuild'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import type { ReaderClient, ReaderEvent, SourcesView } from '../src/reader/api'
import type { Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { serveBridge, workerBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import type { ReaderNote, ReaderService, WslReaderPort } from '../src/reader/service'
import { NO_NODE_EXIT } from '../src/reader/service'
import type { DefaultRoot } from '../src/reader/sources'
import { readSourcesConfig, sourceIdOf } from '../src/reader/sources'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'
import type { WslJob, WslLine } from '../src/reader/wsl-job'
import { EXIT, lineOf, NO_WSL_READER } from '../src/reader/wsl-job'
import { appFormAccess, linuxPathOf, runJob, wslHost } from '../wsl-reader/reader'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = resolve(HERE, '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs')
const REPO = '/home/dev/projects/example-app'
const DISTRO = 'Test'
const AGY_ROWS: readonly AgySummaryRow[] = [
  { conversationId: '00000000-0000-4000-8000-0000000000e1', workspaceUris: [`file://${REPO}`], parentConversationId: '', nestingDepth: 0, agentName: '' },
]

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function* filesUnder(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

/** `/a/b` as the app names it inside the test distro. */
const unc = (posix: string): string => `\\\\wsl.localhost\\${DISTRO}${posix.replaceAll('/', '\\')}`

/** The fixture runs in a temp home, and the three roots as the app names them. */
function home(): { readonly root: string; readonly roots: readonly { readonly path: string; readonly runner: 'claude_code' | 'codex' | 'agy' }[] } {
  const root = mkdtempSync(join(tmpdir(), 'runs-wsl-'))
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true })
  })
  for (const [from, to] of [
    ['claude', '.claude/projects'],
    ['codex', '.codex/sessions'],
    ['agy', '.gemini/antigravity-cli'],
  ] as const) {
    for (const path of filesUnder(join(FIXTURES, from))) {
      const target = join(root, to, relative(join(FIXTURES, from), path))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, readFileSync(path))
    }
  }
  return {
    root,
    roots: [
      { path: unc(join(root, '.claude', 'projects')), runner: 'claude_code' },
      { path: unc(join(root, '.codex', 'sessions')), runner: 'codex' },
      { path: unc(join(root, '.gemini', 'antigravity-cli')), runner: 'agy' },
    ],
  }
}

/** git as the fixtures need it, asked with Linux paths, as inside WSL. */
function fakeGit(): ScanHost & { readonly asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    gitCommonDir: (cwd: AbsPath) => {
      asked.push(cwd)
      return Promise.resolve(absPath(`${cwd.startsWith(REPO) ? REPO : cwd}/.git`))
    },
    agySummaries: () => Promise.resolve(AGY_ROWS),
  }
}

function fileStore(path: string): { read(): Promise<Uint8Array | null>; write(b: Uint8Array): Promise<void> } {
  return {
    read: async () => {
      try {
        return await readFile(path)
      } catch {
        return null
      }
    },
    write: async (bytes) => {
      await writeFile(`${path}.tmp`, bytes)
      await rename(`${path}.tmp`, path)
    },
  }
}

const jobOver = (index: string, roots: ReturnType<typeof home>['roots'], mode: WslJob['mode'] = 'incremental'): WslJob => ({
  format: 1,
  mode,
  index,
  sources: roots.map((r) => ({ id: sourceIdOf(r.path), label: 'devbox', runner: r.runner, rootPath: r.path })),
  keep: [],
})

describe('linuxPathOf', () => {
  it('maps the app’s WSL paths to Linux ones, keeps POSIX paths, and refuses the rest', () => {
    expect(linuxPathOf('\\\\wsl.localhost\\Ubuntu\\home\\ada\\.claude\\projects')).toBe('/home/ada/.claude/projects')
    expect(linuxPathOf('//wsl$/Ubuntu/home/ada')).toBe('/home/ada')
    expect(linuxPathOf('\\\\WSL.LOCALHOST\\Ubuntu')).toBe('/')
    expect(linuxPathOf('/home/ada/x')).toBe('/home/ada/x')
    expect(linuxPathOf('C:\\Users\\ada')).toBeNull()
    expect(linuxPathOf('\\\\server\\share\\x')).toBeNull()
  })
})

describe('wslHost', () => {
  it('takes a missing Antigravity database as no rows, and rejects for one it cannot read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-wsl-agy-'))
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true })
    })
    const root = absPath(unc(dir))
    expect(await wslHost().agySummaries(root)).toEqual([])
    writeFileSync(join(dir, 'conversation_summaries.db'), 'not a database at all, just text')
    await expect(wslHost().agySummaries(root)).rejects.toThrow('conversation_summaries.db')
    await expect(wslHost().agySummaries(root)).rejects.toThrow('cannot read')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('rejects inaccessible worktree metadata but accepts an ordinary folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-wsl-worktree-'))
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true })
    })
    const repo = join(dir, 'repo')
    const worktree = join(dir, 'worktree')
    const ordinary = join(dir, 'ordinary')
    const bare = join(dir, 'bare.git')
    mkdirSync(ordinary)
    execFileSync('git', ['init', '-q', '--bare', bare])
    execFileSync('git', ['init', '-q', repo])
    execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.test', 'commit', '-qm', 'Fixture', '--allow-empty'])
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', worktree])
    const host = wslHost()
    expect(await host.gitCommonDir(absPath(ordinary))).toBeNull()
    expect(await host.gitCommonDir(absPath(bare))).toBe(bare)
    expect(await host.gitCommonDir(absPath(worktree))).toBe(join(repo, '.git'))
    const metadata = join(worktree, '.git')
    chmodSync(metadata, 0)
    try {
      await expect(host.gitCommonDir(absPath(worktree))).rejects.toThrow(/permission denied/i)
    } finally {
      chmodSync(metadata, 0o644)
    }
    expect(await host.gitCommonDir(absPath(worktree))).toBe(join(repo, '.git'))

    // Git can emit its ordinary no-repository diagnostic when it skips a .git directory.
    const gitDir = join(repo, '.git')
    const child = join(repo, 'child')
    mkdirSync(child)
    chmodSync(gitDir, 0)
    try {
      await expect(host.gitCommonDir(absPath(child))).rejects.toThrow('git did not answer')
    } finally {
      chmodSync(gitDir, 0o755)
    }
    expect(await host.gitCommonDir(absPath(child))).toBe(gitDir)

    const nested = join(child, 'nested')
    execFileSync('git', ['init', '-q', nested])
    const nestedGitDir = join(nested, '.git')
    chmodSync(nestedGitDir, 0)
    try {
      await expect(host.gitCommonDir(absPath(nested))).rejects.toThrow('Git skipped a nested .git marker')
    } finally {
      chmodSync(nestedGitDir, 0o755)
    }
    expect(await host.gitCommonDir(absPath(nested))).toBe(nestedGitDir)
  })

  it('distinguishes a Windows folder recorded in WSL from a confirmed non-repository', async () => {
    const host = wslHost()
    expect(await host.gitCommonDir(absPath('C:\\sandbox\\notes'))).toBe('unsupported')
    expect(host.calls()).toBe(0)
  })

  it('accepts a missing folder and rejects missing git, an unexplained exit or a signal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-wsl-git-'))
    const path = process.env['PATH']
    cleanups.push(() => {
      process.env['PATH'] = path
      rmSync(dir, { recursive: true, force: true })
    })
    process.env['PATH'] = dir
    await expect(wslHost().gitCommonDir(absPath(REPO))).rejects.toThrow('git did not answer')
    writeFileSync(join(dir, 'git'), '#!/bin/sh\nexit 128\n', { mode: 0o755 })
    expect(await wslHost().gitCommonDir(absPath(join(dir, 'missing')))).toBeNull()
    await expect(wslHost().gitCommonDir(absPath(dir))).rejects.toThrow('git did not answer')
    // Git exits with the same code for a folder it cannot enter: here, a link to itself.
    const loop = join(dir, 'loop')
    symlinkSync(loop, loop)
    await expect(wslHost().gitCommonDir(absPath(loop))).rejects.toThrow('ELOOP')
    // A signal ends it, as the ten-second limit does.
    writeFileSync(join(dir, 'git'), '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 })
    await expect(wslHost().gitCommonDir(absPath(REPO))).rejects.toThrow()
  })
})

describe('workerBridge', () => {
  it('passes on that the Antigravity rows could not be read, not an empty list', async () => {
    const { port1, port2 } = new MessageChannel()
    cleanups.push(() => {
      port1.close()
      port2.close()
    })
    let answer = (): Promise<readonly AgySummaryRow[]> => Promise.reject(new Error('locked'))
    const services: Pick<ReaderHostServices, 'agySummaries' | 'onSources'> = { agySummaries: () => answer(), onSources: () => () => undefined }
    serveBridge(port2, services as ReaderHostServices)
    const { host } = workerBridge(port1)
    port1.start()
    port2.start()
    await expect(host.agySummaries(absPath('/home/dev/.gemini/antigravity-cli'))).rejects.toThrow('locked')
    answer = () => Promise.resolve(AGY_ROWS)
    expect(await host.agySummaries(absPath('/home/dev/.gemini/antigravity-cli'))).toEqual(AGY_ROWS)
  })
})

describe('runJob', () => {
  it.skipIf(process.platform === 'win32').each(['hooks', 'objects'])('files a run started in .git/%s under its repository', async (subdir) => {
    const { root, roots } = home()
    const repo = join(root, 'repo')
    execFileSync('git', ['init', '-q', repo])
    const sources = roots.filter((source) => source.runner === 'claude_code')
    for (const path of filesUnder(join(root, '.claude', 'projects'))) {
      writeFileSync(path, readFileSync(path, 'utf8').replaceAll(REPO, join(repo, '.git', subdir)))
    }
    const index = join(root, 'wsl-index.json')
    const lines: WslLine[] = []
    const deps = {
      files: nodeFileAccess(),
      host: wslHost(),
      store: fileStore(index),
      print: (line: WslLine) => lines.push(line),
      clock: () => performance.now(),
      now: () => Date.now(),
    }
    for (const mode of ['full', 'incremental'] as const) {
      expect(await runJob(jobOver(index, sources, mode), deps)).toBe('done')
      const snapshot = scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))
      expect(snapshot?.entries.map((entry) => entry.projectId), mode).toEqual([repo])
      expect(lines.at(-1), mode).toMatchObject({ type: 'done', problems: [] })
    }
  })

  it.skipIf(process.platform === 'win32')('asks again once git is installed, so sibling repositories are not left together', async () => {
    const { root, roots } = home()
    const sources = roots.filter((source) => source.runner !== 'agy')
    const repos = [join(root, 'trees', 'alpha'), join(root, 'trees', 'beta')]
    for (const [i, folder] of ['.claude', '.codex'].entries()) {
      execFileSync('git', ['init', '-q', repos[i] ?? ''])
      for (const path of filesUnder(join(root, folder))) {
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(JSON.stringify(REPO), JSON.stringify(repos[i])))
      }
    }
    const index = join(root, 'wsl-index.json')
    const run = async (): Promise<readonly string[]> => {
      expect(await runJob(jobOver(index, sources), {
        files: nodeFileAccess(),
        host: wslHost(),
        store: fileStore(index),
        print: () => undefined,
        clock: () => performance.now(),
        now: () => Date.now(),
      })).toBe('done')
      const snapshot = scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))
      return (snapshot?.entries.map((entry) => String(entry.projectId)) ?? []).sort()
    }
    const path = process.env['PATH']
    cleanups.push(() => {
      process.env['PATH'] = path
    })
    process.env['PATH'] = join(root, 'no-git-here')
    expect(await run()).toEqual(repos)
    expect(scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))?.projects.flatMap((p) => p.worktreePaths)).toEqual([])

    process.env['PATH'] = path
    expect(await run()).toEqual(repos)
    expect(scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))?.projects.flatMap((p) => p.worktreePaths).sort()).toEqual(repos)
  })

  it('indexes under the app’s paths, then a second run reads nothing and leaves the file as it was', async () => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const lines: WslLine[] = []
    const run = (): Promise<string> =>
      runJob(jobOver(index, roots), {
        files: nodeFileAccess(),
        host: fakeGit(),
        store: fileStore(index),
        print: (l) => lines.push(l),
        clock: () => performance.now(),
        now: () => Date.now(),
      })

    expect(await run()).toBe('done')
    const first = lines.at(-1)
    expect(first).toMatchObject({ type: 'done', runs: 4, changedRuns: 4 })
    expect(lines[0]).toMatchObject({ type: 'started', snapshot: 'none', runs: 0 })
    expect(lines.some((l) => l.type === 'progress')).toBe(true)
    const snapshot = scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))
    expect(snapshot?.entries).toHaveLength(4)
    for (const f of snapshot?.files ?? []) expect(f.path.startsWith(`\\\\wsl.localhost\\${DISTRO}\\`)).toBe(true)
    // Projects keep git's Linux answers: the logs record Linux paths.
    expect(snapshot?.projects.map((p) => p.repoRoot)).toContain(REPO)
    const mtime = statSync(index).mtimeMs

    lines.length = 0
    expect(await run()).toBe('done')
    expect(lines[0]).toMatchObject({ type: 'started', snapshot: 'loaded', runs: 4 })
    expect(lines.at(-1)).toMatchObject({ type: 'done', runs: 4, changedRuns: 0, bytesRead: 0, filesRead: 0 })
    expect(statSync(index).mtimeMs).toBe(mtime)
  })

  it('names a missing root by the app’s path, and drops a source the job no longer names', async () => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const deps = (lines: WslLine[]): Parameters<typeof runJob>[1] => ({
      files: nodeFileAccess(),
      host: fakeGit(),
      store: fileStore(index),
      print: (l) => lines.push(l),
      clock: () => performance.now(),
      now: () => Date.now(),
    })
    await runJob(jobOver(index, roots), deps([]))
    const gone = unc(join(root, 'nowhere'))
    const lines: WslLine[] = []
    const job: WslJob = { ...jobOver(index, roots.slice(1)), sources: [...jobOver(index, roots.slice(1)).sources, { id: 'gone', label: 'x', runner: 'codex', rootPath: gone }] }
    await runJob(job, deps(lines))
    const done = lines.at(-1)
    if (done?.type !== 'done') throw new Error(JSON.stringify(done))
    // The fixtures hold Claude Code 1 run, Codex 1 and Antigravity 2: Claude Code left.
    expect(done.runs).toBe(3)
    expect(done.problems).toContainEqual({ sourceId: 'gone', path: gone, problem: { kind: 'unreadable', reason: 'not-found' } })
  })

  it('a job of one source keeps the others it is told to keep, so a later job of all reads nothing', async () => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const deps = (lines: WslLine[]): Parameters<typeof runJob>[1] => ({
      files: nodeFileAccess(),
      host: fakeGit(),
      store: fileStore(index),
      print: (l) => lines.push(l),
      clock: () => performance.now(),
      now: () => Date.now(),
    })
    await runJob(jobOver(index, roots), deps([]))
    const all = jobOver(index, roots)
    const agyOnly: WslJob = { ...all, sources: all.sources.slice(2), keep: all.sources.slice(0, 2).map((s) => s.id) }
    const one: WslLine[] = []
    await runJob(agyOnly, deps(one))
    expect(one.at(-1)).toMatchObject({ type: 'done', runs: 4 })

    const again: WslLine[] = []
    await runJob(all, deps(again))
    expect(again.at(-1)).toMatchObject({ type: 'done', runs: 4, changedRuns: 0, filesRead: 0, bytesRead: 0 })
  })

  it('a cancelled scan keeps what it finished and says so', async () => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const stop = new AbortController()
    const lines: WslLine[] = []
    const files = appFormAccess(nodeFileAccess())
    const outcome = await runJob(jobOver(index, roots), {
      files: {
        stat: (p) => files.stat(p),
        list: (p) => files.list(p),
        readRange: async (p, o, l) => {
          stop.abort()
          return files.readRange(p, o, l)
        },
      },
      host: fakeGit(),
      store: fileStore(index),
      print: (l) => lines.push(l),
      clock: () => performance.now(),
      now: () => Date.now(),
      signal: stop.signal,
    })
    expect(outcome).toBe('cancelled')
    expect(lines.at(-1)?.type).toBe('cancelled')
    expect(scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))).not.toBeNull()
  })
})

/* -------------------------------------------------- the bundled command -- */

describe('the command', () => {
  let bundle = ''
  beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), 'runs-wsl-bundle-'))
    bundle = join(out, 'wsl-reader.mjs')
    await build({ entryPoints: [resolve(HERE, '..', 'wsl-reader', 'main.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent' })
    return () => {
      rmSync(out, { recursive: true, force: true })
    }
  })

  /** Runs the bundle as `wsl.exe` would, stdin held open until `closeAfterMs`. */
  function command(job: string, closeAfterMs: number | null = null): Promise<{ code: number | null; lines: WslLine[] }> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [bundle, '--job', job], { stdio: ['pipe', 'pipe', 'inherit'] })
      let out = ''
      child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')))
      if (closeAfterMs !== null) setTimeout(() => child.stdin.end(), closeAfterMs)
      child.on('error', fail)
      child.on('close', (code) => {
        child.stdin.destroy()
        done({ code, lines: out.split('\n').flatMap((l) => (l === '' ? [] : [lineOf(l)].flatMap((x) => (x === null ? [] : [x])))) })
      })
      // A finished reader exits whatever its stdin; one still reading stops when stdin closes.
      setTimeout(() => child.stdin.end(), 20_000)
    })
  }

  it('scans, prints JSON lines, exits 0; a live holder of the lock makes it busy', async () => {
    const { root, roots } = home()
    const index = join(root, 'out', 'wsl-index.json')
    const job = join(root, 'job.json')
    writeFileSync(job, JSON.stringify(jobOver(index, roots)))
    const first = await command(job)
    expect(first.code).toBe(EXIT.done)
    expect(first.lines.at(-1)).toMatchObject({ type: 'done', runs: 4 })

    writeFileSync(`${index}.lock`, String(process.pid))
    const busy = await command(job)
    expect(busy.code).toBe(EXIT.busy)
    expect(busy.lines).toEqual([{ type: 'busy', pid: process.pid }])
    // A dead holder's lock is taken over.
    writeFileSync(`${index}.lock`, '999999')
    expect((await command(job)).code).toBe(EXIT.done)
  })

  it('a bad job fails with a reason, and a missing argument is a usage error', async () => {
    const { root } = home()
    const job = join(root, 'job.json')
    writeFileSync(job, JSON.stringify({ format: 9 }))
    const bad = await command(job)
    expect(bad.code).toBe(EXIT.failed)
    expect(bad.lines).toEqual([{ type: 'failed', why: "the job's format is not 1" }])
  })
})

/* ----------------------------------------- the app, through its worker -- */

interface Disk {
  config: Uint8Array
  snapshot: Uint8Array
}

/** The window: no file of a WSL source is read here, so every read refuses. */
function services(
  defaults: () => Promise<readonly DefaultRoot[]>,
  disk: Disk,
  wsl: WslReaderPort | undefined,
  files?: ReturnType<typeof appFormAccess>,
): ReaderHostServices & { readonly reads: string[] } {
  const reads: string[] = []
  const refuse = (path: string): Promise<never> => {
    reads.push(path)
    return Promise.reject(Object.assign(new Error('not read in the window'), { reason: 'io' }))
  }
  let open: readonly SourceFolder[] = []
  const scoped = (path: AbsPath) => open.some((folder) => path.startsWith(folder.path + '/') || path.startsWith(folder.path + '\\'))
  return {
    reads,
    stat: (p) => files !== undefined && scoped(p) ? files.stat(p) : refuse(p),
    list: (p) => refuse(p),
    read: (p, offset, length) => files !== undefined && scoped(p) ? files.readRange(p, offset, length) : refuse(p),
    gitCommonDirs: (cwds) => Promise.resolve(cwds.map(() => null)),
    agySummaries: () => Promise.resolve([]),
    readSnapshot: () => Promise.resolve(disk.snapshot.slice()),
    writeSnapshot: (bytes) => {
      disk.snapshot = new Uint8Array(bytes)
      return Promise.resolve()
    },
    sources: () => Promise.resolve(open),
    onSources: () => () => undefined,
    readSourcesConfig: () => Promise.resolve(disk.config.slice()),
    writeSourcesConfig: (bytes) => {
      disk.config = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: (path, runner) => {
      reads.push(`open ${path}`)
      open = [...open, { path, runner }]
      return Promise.resolve(open)
    },
    closeFolder: (path) => {
      open = open.filter((f) => f.path !== path)
      return Promise.resolve(open)
    },
    sourceDefaults: async () => ({ machineName: 'devbox', roots: await defaults() }),
    ...(wsl === undefined ? {} : { wsl }),
  }
}

/** `wsl_reader_scan` as a stand-in: the same `runJob`, in this process, on the Linux disk. */
function inProcessWsl(index: string, host: () => ScanHost = fakeGit): WslReaderPort & { runs: number; modes: string[] } {
  const port = {
    runs: 0,
    modes: [] as string[],
    async scan(_distro: string, job: Parameters<WslReaderPort['scan']>[1], onLine: (line: string) => void) {
      port.runs += 1
      port.modes.push(job.mode)
      let last: string | null = null
      const t0 = performance.now()
      await runJob(
        { format: 1, mode: job.mode, index, sources: job.sources, keep: job.keep },
        {
          files: nodeFileAccess(),
          host: host(),
          store: fileStore(index),
          print: (l) => {
            last = JSON.stringify(l)
            onLine(last)
          },
          clock: () => performance.now(),
          now: () => Date.now(),
        },
      )
      return { code: 0, last, stderr: '', elapsedMs: performance.now() - t0 }
    },
    stop: () => Promise.resolve(),
    readIndex: async () => new Uint8Array(await readFile(index)),
  }
  return port
}

/** `wsl.exe` that never answers, as on 2 Dec. */
const downWsl: WslReaderPort = {
  scan: () => Promise.reject(new Error('the WSL reader printed nothing for 60 s and was stopped')),
  stop: () => Promise.resolve(),
  readIndex: () => Promise.reject(new Error('unreachable')),
}

interface Harness {
  readonly client: ReaderClient
  readonly service: ReaderService
  readonly seen: ReaderEvent[]
  readonly notes: ReaderNote[]
}

function launch(s: ReaderHostServices, copies?: Parameters<typeof runReaderWorker>[2]): Harness {
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
  })
  const notes: ReaderNote[] = []
  const seen: ReaderEvent[] = []
  const windowSide = port2 as unknown as Port
  if (s.storageRoot === undefined && copies === undefined) {
    const storage = mkdtempSync(join(tmpdir(), 'runs-empty-storage-'))
    cleanups.push(() => { rmSync(storage, { recursive: true, force: true }) })
    s = { ...s, storageRoot: () => Promise.resolve(absPath(storage)), storageDisk: nodeStorageDisk() }
  }
  serveBridge(windowSide, s, (note) => notes.push(note))
  const client = readerClient(workerTransport(windowSide))
  client.subscribe((event) => seen.push(event))
  const service = runReaderWorker(port1, undefined, copies)
  port1.start()
  port2.start()
  return { client, service, seen, notes }
}

async function view(h: Harness): Promise<SourcesView> {
  const reply = await h.client.getSourcesView({})
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

describe('the app with the WSL reader', () => {
  const defaultsOf = (root: string, roots: ReturnType<typeof home>['roots']): readonly DefaultRoot[] =>
    roots.map((r) => ({ path: r.path, runner: r.runner, host: { kind: 'wsl', distro: DISTRO, home: root } }))

  it('a fresh profile scans in WSL and opens scoped folders only when copying starts', async () => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const wsl = inProcessWsl(join(root, 'wsl-index.json'))
    const window = services(() => Promise.resolve(defaultsOf(root, roots)), disk, wsl, appFormAccess(nodeFileAccess()))
    const storageRoot = absPath(join(root, 'storage'))
    const store = await CopyStore.open(nodeStorageDisk(), storageRoot)
    const h = launch(window, () => Promise.resolve(store))
    await h.service.ready
    await h.service.idle()

    expect(wsl.runs).toBe(1)
    // The app's empty index makes its scan full; the reader keeps its own index, so it is not.
    expect(wsl.modes).toEqual(['incremental'])
    expect(window.reads).toEqual([])
    expect(h.service.runCount).toBe(4)
    const v = await view(h)
    expect(v.sources.map((s) => [s.runner, s.status])).toEqual([
      ['claude_code', 'ok'],
      ['codex', 'ok'],
      ['agy', 'ok'],
    ])
    expect(v.sources.every((s) => s.fileCount > 0 && s.lastScannedAt !== null)).toBe(true)
    expect(h.seen.some((e) => e.kind === 'scan-progress')).toBe(true)
    expect(h.notes.find((n) => n.kind === 'wsl-scanned')).toMatchObject({ distro: DISTRO, outcome: 'done', runs: 4 })
    // The app's own snapshot holds the runs under the app's paths.
    const saved = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    expect(saved?.entries).toHaveLength(4)
    if (saved === null) throw new Error('missing snapshot')
    const plan = copyPlanOf(saved, v.sources, [], [])
    expect(plan.estimatedCopyBytes).toBeGreaterThan(0)
    expect((await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).ok).toBe(true)
    await h.service.idle()
    expect(store.storedCopyBytes).toBe(plan.estimatedCopyBytes)
    for (const file of plan.files) expect(store.copyOf(file.original)).not.toBeNull()
    for (const row of store.copies()) {
      const path = linuxPathOf(row.original)
      if (path === null) throw new Error('unexpected source path')
      expect(readFileSync(join(storageRoot, row.stored))).toEqual(readFileSync(path))
    }
  })

  it.each([
    { change: 'disable copying', policy: { keepCopy: false, excludePatterns: [], purgeStoredCopy: false } },
    { change: 'purge copies', policy: { keepCopy: false, excludePatterns: [], purgeStoredCopy: true } },
    { change: 'exclude the source', policy: { keepCopy: true, excludePatterns: ['.claude'], purgeStoredCopy: false } },
  ])('does not write WSL content when asked to $change during a folder open', async ({ policy }) => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const wsl = inProcessWsl(join(root, 'wsl-index.json'))
    const window = services(
      () => Promise.resolve(defaultsOf(root, roots.filter((source) => source.runner === 'claude_code'))),
      disk, wsl, appFormAccess(nodeFileAccess()),
    )
    let markOpening = (): void => undefined
    let releaseOpen = (): void => undefined
    const opening = new Promise<void>((resolve) => { markOpening = resolve })
    const held = new Promise<void>((resolve) => { releaseOpen = resolve })
    const storageRoot = absPath(join(root, 'storage'))
    const storageDisk = nodeStorageDisk()
    const writes: number[] = []
    const h = launch({
      ...window,
      openFolder: async (path, runner) => {
        markOpening()
        await held
        return window.openFolder(path, runner)
      },
      storageRoot: () => Promise.resolve(storageRoot),
      storageDisk: {
        ...storageDisk,
        append: (path, bytes) => storageDisk.append(path, bytes).then(() => { writes.push(bytes.byteLength) }),
      },
    })
    await h.service.ready
    await h.service.idle()

    try {
      const enabled = await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })
      expect(enabled).toMatchObject({ ok: true, value: { keepCopy: true } })
      if (!enabled.ok) throw new Error('copying was not enabled')
      expect(enabled.value.estimatedCopyBytes).toBeGreaterThan(0)
      await opening
      expect(await h.client.setStoragePolicy(policy)).toMatchObject({
        ok: true,
        value: { keepCopy: policy.keepCopy, excludePatterns: policy.excludePatterns, storedCopyBytes: 0 },
      })
      expect(existsSync(storageRoot)).toBe(false)
    } finally {
      releaseOpen()
    }

    await h.service.idle()
    const reopened = await CopyStore.open(storageDisk, storageRoot)
    expect(writes).toHaveLength(0)
    expect(reopened.copies()).toEqual([])
  })

  it('reopens a record under the project in an adopted snapshot even when its log is unchanged', async () => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const index = join(root, 'wsl-index.json')
    let project = REPO
    const wsl = inProcessWsl(index, () => ({
      ...fakeGit(),
      gitCommonDir: (cwd) => Promise.resolve(absPath((cwd.startsWith(REPO) ? project : cwd) + '/.git')),
    }))
    const h = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, wsl, appFormAccess(nodeFileAccess())))
    await h.service.idle()
    const saved = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    const run = saved?.entries.find((entry) => entry.runner === 'codex')
    if (run === undefined) throw new Error('missing fixture run')
    expect(await h.client.getRecordView({ runId: run.runId })).toMatchObject({ ok: true, value: { project: { repoRoot: REPO } } })

    project = '/home/dev/projects/renamed'
    expect(await h.client.rescanSources({ sourceIds: null, mode: 'full' })).toMatchObject({ ok: true })
    await h.service.idle()
    expect(await h.client.getRecordView({ runId: run.runId })).toMatchObject({ ok: true, value: { project: { repoRoot: project } } })
  })

  it('closes a WSL record folder that finishes opening after its source was removed', async () => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const host = services(() => Promise.resolve(defaultsOf(root, roots)), disk, inProcessWsl(join(root, 'wsl-index.json')))
    let announce: (folders: readonly SourceFolder[]) => void = () => undefined
    let release = (): void => undefined
    let opening = (): void => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { opening = resolve })
    const h = launch({
      ...host,
      onSources: (handler) => {
        announce = handler
        return () => undefined
      },
      openFolder: async (path, runner) => {
        opening()
        await gate
        const folders = await host.openFolder(path, runner)
        announce(folders)
        return folders
      },
    })
    await h.service.idle()
    const saved = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    const run = saved?.entries[0]
    if (run === undefined) throw new Error('missing WSL run')
    const record = h.client.getRecordView({ runId: run.runId })
    await started
    expect(await h.client.removeSource({ sourceId: run.sourceId, deleteStoredCopy: false })).toMatchObject({ ok: true })
    release()
    await record
    expect(await host.sources()).toEqual([])
    expect((await view(h)).sources.map((source) => source.id)).not.toContain(run.sourceId)
    expect((await view(launch(host))).sources.map((source) => source.id)).not.toContain(run.sourceId)
  })

  it.each(['missing reader', 'missing Node'])('skips discovery on saved WSL scan fallback opens (%s)', async (reason) => {
    const { root, roots } = home()
    const defaults = defaultsOf(root, roots)
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    await launch(services(() => Promise.resolve(defaults), disk, downWsl)).service.idle()

    let probes = 0
    const host = services(() => {
      probes += 1
      return Promise.resolve(defaults)
    }, disk, {
      ...downWsl,
      scan: () => reason === 'missing reader'
        ? Promise.reject(new Error(NO_WSL_READER))
        : Promise.resolve({ code: NO_NODE_EXIT, last: null, stderr: '', elapsedMs: 0 }),
    })
    let announce: (folders: readonly SourceFolder[]) => void = () => undefined
    const h = launch({
      ...host,
      onSources: (handler) => {
        announce = handler
        return () => undefined
      },
      openFolder: async (path, runner) => {
        const folders = await host.openFolder(path, runner)
        announce(folders)
        return folders
      },
    })
    await h.service.idle()
    expect(await host.sources()).toHaveLength(3)
    expect(probes).toBe(0)
  })

  it('a rescan of one WSL source keeps the others in the reader\'s index, so a rescan of all reads nothing', async () => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const wsl = inProcessWsl(join(root, 'wsl-index.json'))
    const h = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, wsl))
    await h.service.ready
    await h.service.idle()
    const sources = (await view(h)).sources
    const agy = sources.find((s) => s.runner === 'agy')
    if (agy === undefined) throw new Error('no agy source')

    const one = await h.client.rescanSources({ sourceIds: [agy.id], mode: 'incremental' })
    expect(one.ok).toBe(true)
    await h.service.idle()
    const all = await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
    expect(all.ok).toBe(true)
    await h.service.idle()

    const scanned = h.notes.filter((n) => n.kind === 'wsl-scanned')
    expect(scanned).toHaveLength(3)
    expect(scanned.at(-1)).toMatchObject({ outcome: 'done', runs: 4, filesRead: 0, changedRuns: 0 })
    expect(h.service.runCount).toBe(4)
  })

  it('with WSL down, a relaunch shows the saved runs at once, waits on no probe, and marks the sources', async () => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const first = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, inProcessWsl(join(root, 'wsl-index.json'))))
    await first.service.idle()

    // The probe never answers and the reader cannot be reached.
    const never = new Promise<readonly DefaultRoot[]>(() => undefined)
    const h = launch(services(() => never, disk, downWsl))
    await h.service.ready
    expect(h.service.runCount).toBe(4)
    await h.service.idle()
    const v = await view(h)
    expect(h.service.runCount).toBe(4)
    expect(v.sources.map((s) => s.status)).toEqual(['error', 'error', 'error'])
    expect(v.sources.every((s) => s.fileCount > 0)).toBe(true)
    expect(h.notes.find((n) => n.kind === 'wsl-scanned')).toMatchObject({ outcome: 'unreachable' })
  })

  it('a reader that cannot start after a format change leaves the runs the last reader saved, not an empty Index', async () => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const first = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, inProcessWsl(index)))
    await first.service.idle()
    // The app's own snapshot is of the format before, so it loads empty; the reader's file is
    // current, as a reader left running by a window reloaded mid-scan leaves it.
    const old: unknown = JSON.parse(new TextDecoder().decode(disk.snapshot))
    if (typeof old !== 'object' || old === null) throw new Error('no saved snapshot')
    disk.snapshot = new TextEncoder().encode(JSON.stringify({ ...old, format: SCAN_INDEX_FORMAT - 1 }))

    // `wsl.exe` failed to start node on every try (exit -1, no line), as on 4 Dec.
    const failedStart: WslReaderPort = {
      scan: () => Promise.resolve({ code: -1, last: null, stderr: '', elapsedMs: 30_000 }),
      stop: () => Promise.resolve(),
      readIndex: async () => new Uint8Array(await readFile(index)),
    }
    const h = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, failedStart))
    await h.service.ready
    expect(h.service.runCount).toBe(0)
    await h.service.idle()

    expect(h.notes.find((n) => n.kind === 'wsl-scanned')).toMatchObject({ outcome: 'unreachable' })
    expect(h.service.runCount).toBe(4)
    const v = await view(h)
    expect(v.sources.map((s) => s.status)).toEqual(['error', 'error', 'error'])
    expect(v.sources.every((s) => s.fileCount > 0)).toBe(true)
    const saved = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    expect(saved?.format).toBe(SCAN_INDEX_FORMAT)
    expect(saved?.entries).toHaveLength(4)
  })

  const [removed, added, inWsl] = ['removed', 'added', 'in-wsl'].map((n) => `/home/dev/projects/${n}`) as [string, string, string]

  /** Claude Code logs on this PC, one project of them (`removed`) at the origin, and a Codex project in WSL. */
  const split = () => {
    const { root, roots } = home()
    const claudeDir = join(root, '.claude', 'projects')
    const main = readFileSync(join(FIXTURES, 'claude', '-home-dev-projects-example-app', '00000000-0000-4000-8000-000000000101.jsonl'), 'utf8')
    /** A local run on `day` in a project of its own; returns its file. */
    const localRun = (cwd: string, session: string, day: string): string => {
      const file = join(claudeDir, cwd.replaceAll('/', '-'), `00000000-0000-4000-8000-${session}.jsonl`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, main.replaceAll('000000000101', session).replaceAll(JSON.stringify(REPO), JSON.stringify(cwd)).replaceAll('2026-11-20', day))
      return file
    }
    const removedFile = localRun(removed, '000000000301', '2026-11-18')
    for (const path of filesUnder(join(root, '.codex'))) {
      writeFileSync(path, readFileSync(path, 'utf8').replaceAll(JSON.stringify(REPO), JSON.stringify(inWsl)))
    }

    // Claude Code is on this PC and Codex is in WSL.
    const defaults = (): Promise<readonly DefaultRoot[]> =>
      Promise.resolve([{ path: claudeDir, runner: 'claude_code', host: null }, ...defaultsOf(root, roots.filter((r) => r.runner === 'codex'))])
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const local = nodeFileAccess()
    const windowOver = (wsl: WslReaderPort): ReaderHostServices => ({
      ...services(defaults, disk, wsl),
      gitCommonDirs: (cwds) => Promise.resolve(cwds.map((cwd) => absPath(`${cwd}/.git`))),
      stat: (p) => local.stat(p),
      read: (p, offset, length) => local.readRange(p, offset, length),
      list: async (p) =>
        Promise.all(
          (await local.list(p)).map(async (e) => {
            const info = await local.stat(absPath(join(p, e.name)))
            return { ...e, sizeBytes: info?.sizeBytes ?? 0, mtimeMs: info?.mtimeMs ?? 0 }
          }),
        ),
    })
    const centers = async (h: Harness): Promise<Record<string, { x: number; y: number }>> => {
      const reply = await h.client.getIndexView({ range: 'all', brush: null, asOf: instant(Date.parse('2026-11-30T00:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
      if (!reply.ok) throw new Error(JSON.stringify(reply.error))
      return Object.fromEntries(reply.value.projectGalaxies.map(({ project }) => [project.id, project.galaxyCenter]))
    }
    const savedSlots = (): string[] =>
      scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))?.layout?.map((r) => String(r.projectId)) ?? []

    const reader = inProcessWsl(join(root, 'wsl-index.json'))
    /** A launch whose WSL scan waits for `answer`. */
    const launchGated = (): { h: Harness; answer: () => void } => {
      let answer: () => void = () => undefined
      const gate = new Promise<void>((done) => (answer = done))
      const h = launch(
        windowOver({
          scan: async (...args) => {
            await gate
            return reader.scan(...args)
          },
          stop: (distro) => reader.stop(distro),
          readIndex: (distro) => reader.readIndex(distro),
        }),
      )
      return { h, answer }
    }
    /** Settles when the local scan has ended: it gives its projects their centers then, and `id` one off the origin. */
    const localDone = (h: Harness, id: string): Promise<void> =>
      expect.poll(async () => (await centers(h))[id] ?? { x: 0, y: 0 }, { timeout: 4000 }).not.toEqual({ x: 0, y: 0 })
    /** The first launch, the local scan ending before WSL's, so `removed` takes the origin. */
    const firstCenters = async (): ReturnType<typeof centers> => {
      const { h, answer } = launchGated()
      await localDone(h, REPO)
      answer()
      await h.service.idle()
      const before = await centers(h)
      expect(Object.keys(before).sort()).toEqual([REPO, inWsl, removed].sort())
      expect(before[removed]).toEqual({ x: 0, y: 0 })
      return before
    }
    return { root, disk, reader, removedFile, localRun, windowOver, launchGated, localDone, firstCenters, centers, savedSlots }
  }

  it('does not settle the layout when a completed WSL snapshot arrives after cancellation', async () => {
    const { removedFile, reader, windowOver, firstCenters, centers, savedSlots } = split()
    const before = await firstCenters()
    let entered = (): void => undefined
    let resume = (): void => undefined
    const paused = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { resume = resolve })
    let pause = false
    const h = launch(windowOver({
      scan: (...args) => reader.scan(...args),
      stop: (distro) => reader.stop(distro),
      async readIndex(distro) {
        if (pause) {
          entered()
          await gate
        }
        return reader.readIndex(distro)
      },
    }))
    await h.service.idle()
    rmSync(removedFile)
    pause = true
    const scan = await h.client.rescanSources({ sourceIds: null, mode: 'full' })
    if (!scan.ok) throw new Error(JSON.stringify(scan.error))
    await paused
    const cancelled = h.client.cancelScan({ scanId: scan.value.scanId })
    await h.client.getScanStatus({})
    resume()
    expect(await cancelled).toMatchObject({ ok: true, value: { cancelled: true } })
    await h.service.idle()
    expect(savedSlots()).toContain(removed)
    expect((await centers(h))[inWsl]).toEqual(before[inWsl])

    pause = false
    await h.client.rescanSources({ sourceIds: null, mode: 'full' })
    await h.service.idle()
    expect(savedSlots()).not.toContain(removed)
  })

  it('after a format change, a local scan that ends before the WSL one moves no galaxy, and frees a removed one at the end', async () => {
    const { disk, removedFile, localRun, launchGated, localDone, firstCenters, centers, savedSlots } = split()
    const before = await firstCenters()

    const old = JSON.parse(new TextDecoder().decode(disk.snapshot)) as Record<string, unknown>
    disk.snapshot = new TextEncoder().encode(JSON.stringify({ ...old, format: SCAN_INDEX_FORMAT - 1 }))
    rmSync(removedFile)
    localRun(added, '000000000302', '2026-11-22')

    // The removed project's slot at the origin stays taken until WSL has answered too.
    const { h, answer } = launchGated()
    await localDone(h, added)
    const midway = await centers(h)
    expect(Object.keys(midway).sort()).toEqual([REPO, added].sort())
    answer()
    await h.service.idle()

    const after = await centers(h)
    expect(after).toEqual({ [REPO]: before[REPO], [inWsl]: before[inWsl], [added]: midway[added] })
    expect(savedSlots().sort()).toEqual([REPO, added, inWsl].sort())
  })

  it('a launch over saved centers with no runs and no reason waits for the WSL source it knows only from the source list', async () => {
    const { disk, removedFile, launchGated, firstCenters, centers, savedSlots } = split()
    const before = await firstCenters()
    rmSync(removedFile)
    // As a build before `unfinished` saved it, stopped at the first read of a full rescan.
    const old = JSON.parse(new TextDecoder().decode(disk.snapshot)) as Record<string, unknown>
    disk.snapshot = new TextEncoder().encode(JSON.stringify({ ...old, files: [], entries: [], projects: [], waiting: [] }))

    const { h, answer } = launchGated()
    await expect.poll(async () => Object.keys(await centers(h)), { timeout: 4000 }).toEqual([REPO])
    // The index gives the local project a center only as that scan ends.
    await expect.poll(async () => (await centers(h))[REPO], { timeout: 4000 }).toEqual(before[REPO])
    await new Promise((resolve) => setTimeout(resolve, 50))
    answer()
    await h.service.idle()
    expect(await centers(h)).toEqual({ [REPO]: before[REPO], [inWsl]: before[inWsl] })
    expect(savedSlots().sort()).toEqual([REPO, inWsl].sort())
  })

  it.each(['at once', 'after a launch while WSL is down'] as const)('a project whose log is in WSL and in a local copy keeps its place when the copy goes, relaunched %s', { timeout: 20_000 }, async (when) => {
    const { root, removedFile, reader, windowOver, launchGated, firstCenters, centers, savedSlots } = split()
    await firstCenters()
    const copy = join(root, 'copy', '.codex', 'sessions')
    cpSync(join(root, '.codex', 'sessions'), copy, { recursive: true })

    const h = launch(windowOver(reader))
    await h.service.idle()
    const added = await h.client.addSource({ rootPath: absPath(copy), label: null })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    await h.service.idle()
    await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
    await h.service.idle()
    await h.client.rescanSources({ sourceIds: [added.value.source.id], mode: 'incremental' })
    await h.service.idle()
    const before = await centers(h)
    expect(before[removed]).toEqual({ x: 0, y: 0 })
    expect(before[inWsl]).toBeDefined()

    rmSync(removedFile)
    rmSync(copy, { recursive: true })
    mkdirSync(copy)
    if (when !== 'at once') {
      const down = launch(windowOver({ ...reader, scan: () => Promise.resolve({ code: -1, last: null, stderr: '', elapsedMs: 1 }), readIndex: () => Promise.reject(new Error('WSL is down')) }))
      await down.service.idle()
      expect(savedSlots()).toContain(inWsl)
    }
    // The local scan ends well before the WSL one.
    const { h: next, answer } = launchGated()
    await new Promise((resolve) => setTimeout(resolve, 100))
    answer()
    await next.service.idle()
    expect(await centers(next)).toEqual({ [REPO]: before[REPO], [inWsl]: before[inWsl] })
    expect(savedSlots().sort()).toEqual([REPO, inWsl].sort())
  })

  it('a run gone from WSL stays while the storage folder that may hold its copy cannot be read, then goes when there is none', { timeout: 20_000 }, async () => {
    const { root, reader, windowOver, firstCenters, centers, savedSlots } = split()
    const before = await firstCenters()
    for (const path of filesUnder(join(root, '.codex'))) rmSync(path)
    const unread = launch(windowOver(reader), () => Promise.reject(new Error('the storage folder is locked')))
    await unread.service.idle()
    expect(await centers(unread)).toEqual(before)

    const none = await CopyStore.open(nodeStorageDisk(), absPath(join(root, 'empty-storage')))
    const after = launch(windowOver(reader), () => Promise.resolve(none))
    await after.service.idle()
    expect(savedSlots().sort()).toEqual([REPO, removed].sort())
  })

  it('a log moved to a folder that is added while a scan runs keeps its project’s place', { timeout: 20_000 }, async () => {
    const { root, removedFile, localRun, reader, windowOver, launchGated, firstCenters, centers } = split()
    await firstCenters()
    const file = localRun(added, '000000000302', '2026-11-22')
    const h = launch(windowOver(reader))
    await h.service.idle()
    const before = await centers(h)
    expect(before[added]).toBeDefined()
    expect(before[added]).not.toEqual({ x: 0, y: 0 })

    rmSync(removedFile)
    const folder = join(root, 'moved', '.claude', 'projects')
    cpSync(dirname(file), join(folder, 'moved'), { recursive: true })
    rmSync(file)
    const { h: next, answer } = launchGated()
    await expect.poll(async () => (await centers(next))[added], { timeout: 4000 }).toBeUndefined()
    const reply = await next.client.addSource({ rootPath: absPath(folder), label: null })
    expect(reply.ok).toBe(true)
    answer()
    await next.service.idle()
    expect((await centers(next))[added]).toEqual(before[added])
  })

  it.each(['busy', 'unreachable'] as const)('an older index file, taken while the WSL reader is %s, frees no slot of a project it lacks', async (state) => {
    const { root, disk, removedFile, reader, windowOver, firstCenters, centers, savedSlots } = split()
    const before = await firstCenters()
    rmSync(removedFile)

    const file = join(root, 'wsl-index.json')
    const older = new TextEncoder().encode(
      JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>), files: [], entries: [], projects: [], waiting: [], layout: [] }),
    )
    if (state === 'unreachable') {
      // Its file is taken only when the app holds no run of its sources, as after a format change.
      const old = JSON.parse(new TextDecoder().decode(disk.snapshot)) as Record<string, unknown>
      disk.snapshot = new TextEncoder().encode(JSON.stringify({ ...old, format: SCAN_INDEX_FORMAT - 1 }))
    }
    const stale = launch(
      windowOver({
        scan: () =>
          Promise.resolve(
            state === 'busy'
              ? { code: EXIT.busy, last: JSON.stringify({ type: 'busy', pid: 4242 }), stderr: '', elapsedMs: 1 }
              : { code: -1, last: null, stderr: '', elapsedMs: 1 },
          ),
        stop: () => Promise.resolve(),
        readIndex: () => Promise.resolve(older.slice()),
      }),
    )
    await stale.service.idle()
    expect(stale.notes.find((n) => n.kind === 'wsl-scanned')).toMatchObject({ outcome: state })
    expect(Object.keys(await centers(stale))).toEqual([REPO])
    expect(savedSlots().sort()).toEqual([REPO, inWsl, removed].sort())

    const after = launch(windowOver(reader))
    await after.service.idle()
    expect(await centers(after)).toEqual({ [REPO]: before[REPO], [inWsl]: before[inWsl] })
    expect(savedSlots().sort()).toEqual([REPO, inWsl].sort())
  })

  it('a reader that cannot start never swaps the runs the app holds for an older file of fewer', async () => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const first = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, inProcessWsl(index)))
    await first.service.idle()
    // The reader's file holds one run of the four the app saved.
    const file: unknown = JSON.parse(await readFile(index, 'utf8'))
    if (typeof file !== 'object' || file === null || !('entries' in file) || !Array.isArray(file.entries)) throw new Error('no reader index')
    const fewer = new TextEncoder().encode(JSON.stringify({ ...file, entries: file.entries.slice(0, 1) }))

    const failedStart: WslReaderPort = {
      scan: () => Promise.resolve({ code: -1, last: null, stderr: '', elapsedMs: 30_000 }),
      stop: () => Promise.resolve(),
      readIndex: () => Promise.resolve(fewer),
    }
    const h = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, failedStart))
    await h.service.ready
    expect(h.service.runCount).toBe(4)
    await h.service.idle()

    expect(h.notes.find((n) => n.kind === 'wsl-scanned')).toMatchObject({ outcome: 'unreachable' })
    expect(h.service.runCount).toBe(4)
  })

  it.each([
    ['busy', 'a fresh profile'],
    ['busy', 'an entry already pending'],
    ['cannot start', 'a fresh profile'],
  ] as const)('an older Codex index (reader %s, over %s) stays pending until a scan rereads it', async (state, over) => {
    const { root, roots } = home()
    const index = join(root, 'wsl-index.json')
    const rollout = [...filesUnder(join(root, '.codex'))].find((p) => p.endsWith('0000000000d1.jsonl'))
    if (rollout === undefined) throw new Error('no Codex root rollout')
    writeFileSync(rollout, readFileSync(rollout, 'utf8')
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => (line.includes('"response_id":"resp-d1-2"') ? line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56') : line))
      .join('\n'))
    const working = inProcessWsl(index)
    await launch(services(() => Promise.resolve(defaultsOf(root, roots)), { config: new Uint8Array(0), snapshot: new Uint8Array(0) }, working)).service.idle()
    // As an older reader saved it: cache writes counted as input, and the run priced under its table.
    const current = scanIndexSnapshotOf(JSON.parse(readFileSync(index, 'utf8')))
    if (current === null) throw new Error('no reader index')
    const older = new TextEncoder().encode(JSON.stringify({
      ...current,
      pricesVersion: '2026-01-01',
      entries: current.entries.map((e) => ({
        ...e,
        costEstimate: { kind: 'priced', dollars: 0.01, priceTableVersion: '2026-01-01' },
        tokensBySession: e.tokensBySession.map((models) => models.map((m) => {
          const { cacheWriteUnknownTokens = 0, ...tokens } = m.tokens
          return { ...m, tokens: { ...tokens, inputTokens: tokens.inputTokens + cacheWriteUnknownTokens } }
        })),
      })),
    }))
    writeFileSync(index, older)

    const disk: Disk = { config: new Uint8Array(0), snapshot: over === 'a fresh profile' ? new Uint8Array(0) : older.slice() }
    const port: WslReaderPort = {
      scan: () => Promise.resolve(state === 'busy'
        ? { code: EXIT.busy, last: JSON.stringify({ type: 'busy', pid: 4242 }), stderr: '', elapsedMs: 1 }
        : { code: -1, last: null, stderr: '', elapsedMs: 1 }),
      stop: () => Promise.resolve(),
      readIndex: () => Promise.resolve(older.slice()),
    }
    const savedCodex = (): { kind: string | undefined; why: string | null; waiting: number } => {
      const saved = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
      const entry = saved?.entries.find((e) => e.runner === 'codex')
      expect(saved?.pricesVersion).toBe(PRICES_VERSION)
      const cost = entry?.costEstimate
      return {
        kind: cost?.kind,
        why: cost === undefined || cost.kind === 'priced' ? null : cost.why,
        waiting: saved?.waiting.filter((w) => w.runId === entry?.runId).length ?? 0,
      }
    }
    const h = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, port))
    await h.service.idle()
    expect(h.notes.find((n) => n.kind === 'wsl-scanned')).toMatchObject({ outcome: state === 'busy' ? 'busy' : 'unreachable' })
    expect(savedCodex()).toEqual({ kind: 'unmeasured', why: 'Codex usage rescan pending after pricing migration', waiting: 3 })

    // The reader answers at the next launch, and rereads the rollout.
    await launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, working)).service.idle()
    expect(savedCodex()).toMatchObject({ kind: 'unpriced', waiting: 0 })
    expect(savedCodex().why).toContain('cache-write retention window not recorded for gpt-5.6-sol')
  })

  it('a fresh profile saves an empty list when no WSL roots exist', async () => {
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(() => Promise.resolve([]), disk, downWsl))
    await h.service.idle()
    expect((await view(h)).sources).toEqual([])
    expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [] } })
    const { root, roots } = home()
    const again = launch(services(() => Promise.resolve(defaultsOf(root, roots)), disk, downWsl))
    await again.service.idle()
    expect((await view(again)).sources).toEqual([])
  })

  it('without a WSL reader in the window, it reads the share itself', async () => {
    const { root, roots } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const window = services(() => Promise.resolve(defaultsOf(root, roots)), disk, undefined)
    const h = launch(window)
    await h.service.idle()
    // It opened each folder and asked the window for its files.
    expect(window.reads.filter((r) => r.startsWith('open '))).toHaveLength(3)
    expect(window.reads.some((r) => r.startsWith('\\\\wsl.localhost'))).toBe(true)
  })
})
