// The app's `ScanHost` over the three host commands in
// `src-tauri/src/host/`. The webview cannot run git or open SQLite, so it asks
// Rust: `git_common_dirs` folds worktrees, `agy_summaries` reads agy's database, and
// `wsl_sources` finds the WSL distros and their default roots. On a Mac `local_roots`
// finds the default roots in the home folder, and git runs on the Mac itself.
//
// Every reply is checked here before it is trusted; a reply of the wrong shape reads as
// a failure. A failure rejects: null and [] are answers, and a scan that took one for the
// other would file runs under the wrong project, free the right one's place in the galaxy and
// let never-copy take an unread database for an empty one.

import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { absPath, isAbsolutePath } from 'agent-logs'
import type { AbsPath, GitLookup } from 'agent-logs'

import { isLocalPath } from './sources/id'

/** `invoke` from `@tauri-apps/api/core`, or a stand-in in tests. */
export type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>

/**
 * Where a source's logs live, and so where its paths make sense. A WSL source's logs
 * record Linux paths, so git runs inside its distro. `local` is a computer whose own paths
 * start with `/`: a Mac. A source's config keeps this.
 */
export type SourceHost =
  | { readonly kind: 'windows' }
  | { readonly kind: 'local' }
  | { readonly kind: 'wsl'; readonly distro: string; readonly home: string }

/**
 * One row of agy's `conversation_summaries.db`. `agent-logs` declares the same row as
 * `AgySummaryRow`; this copy could import it from there.
 */
export interface AgySummaryRow {
  readonly conversationId: string
  readonly workspaceUris: readonly string[]
  readonly parentConversationId: string
  readonly nestingDepth: number
  readonly agentName: string
}

/** `ScanHost`, the host side of a scan. */
export interface ScanHost {
  /** Runs `git -C <cwd> rev-parse --path-format=absolute --git-common-dir`; null when git gives none. Rejects when git could not be asked. */
  gitCommonDir(cwd: AbsPath): Promise<GitLookup>
  /** agy only: rows of conversation_summaries.db under the source root; [] when there is none. Rejects when it cannot be read. */
  agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]>
}

/** One `cwd`'s answer where many travel together: a Git lookup or false when the lookup failed. */
export type GitAnswer = GitLookup | false

export interface GitBatch {
  /** git's answer for each `cwd`, in the order asked. */
  readonly dirs: readonly GitAnswer[]
  /** Time inside the host command, without the IPC. */
  readonly elapsedMs: number
}

export type AgyDatabase = 'read' | 'missing' | 'unreadable'

export interface AgyRead {
  readonly database: AgyDatabase
  readonly rows: readonly AgySummaryRow[]
  readonly reason: string | null
  readonly copiedBytes: number
  readonly copyMs: number
  readonly queryMs: number
  readonly skippedRows: number
}

export type RootRunner = 'claude_code' | 'codex' | 'agy'

export interface DefaultRoot {
  readonly runner: RootRunner
  readonly path: AbsPath
  readonly exists: boolean
}

export interface WslSource {
  readonly distro: string
  /** null when the distro is stopped (the app does not start it) or gave no home. */
  readonly home: string | null
  readonly isDefault: boolean
  readonly running: boolean
  readonly roots: readonly DefaultRoot[]
}

/** The host sent a reply this file does not recognize. */
export class HostReplyError extends Error {
  constructor(command: string, detail: string) {
    super(`${command} sent an unexpected reply: ${detail}`)
    this.name = 'HostReplyError'
  }
}

type Fields = Readonly<Record<string, unknown>>

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function fieldsOf(command: string, value: unknown): Fields {
  if (!isFields(value)) throw new HostReplyError(command, 'not an object')
  return value
}

function stringField(command: string, fields: Fields, key: string): string {
  const value = fields[key]
  if (typeof value !== 'string') throw new HostReplyError(command, `${key} is not a string`)
  return value
}

function numberField(command: string, fields: Fields, key: string): number {
  const value = fields[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HostReplyError(command, `${key} is not a number`)
  }
  return value
}

function booleanField(command: string, fields: Fields, key: string): boolean {
  const value = fields[key]
  if (typeof value !== 'boolean') throw new HostReplyError(command, `${key} is not a boolean`)
  return value
}

function arrayField(command: string, fields: Fields, key: string): readonly unknown[] {
  const value = fields[key]
  if (!Array.isArray(value)) throw new HostReplyError(command, `${key} is not a list`)
  return value
}

const pathOrNull = (value: unknown): AbsPath | null =>
  typeof value === 'string' && isAbsolutePath(value) ? absPath(value) : null

/** Checks `git_common_dirs`'s reply: one answer per `cwd` sent. */
export function decodeGitBatch(value: unknown, expected: number): GitBatch {
  const command = 'git_common_dirs'
  const fields = fieldsOf(command, value)
  const dirs = arrayField(command, fields, 'dirs')
  if (dirs.length !== expected) {
    throw new HostReplyError(command, `${String(dirs.length)} answers for ${String(expected)} folders`)
  }
  const answers = Array.from(dirs, (value): GitAnswer => {
    if (value === null || value === 'unsupported' || value === false) return value
    const path = pathOrNull(value)
    if (path === null) throw new HostReplyError(command, 'expected an absolute Git directory, null, unsupported, or false')
    return path
  })
  return { dirs: answers, elapsedMs: numberField(command, fields, 'elapsedMs') }
}

function decodeAgyRow(value: unknown): AgySummaryRow | null {
  if (!isFields(value)) return null
  const { conversationId, workspaceUris, parentConversationId, nestingDepth, agentName } = value
  if (
    typeof conversationId !== 'string' ||
    conversationId.length === 0 ||
    !Array.isArray(workspaceUris) ||
    !workspaceUris.every((uri): uri is string => typeof uri === 'string') ||
    typeof parentConversationId !== 'string' ||
    typeof nestingDepth !== 'number' ||
    !Number.isInteger(nestingDepth) ||
    typeof agentName !== 'string'
  ) {
    return null
  }
  return { conversationId, workspaceUris, parentConversationId, nestingDepth, agentName }
}

const AGY_DATABASE: readonly AgyDatabase[] = ['read', 'missing', 'unreadable']

/** Checks `agy_summaries`'s reply. A row of the wrong shape is dropped and counted as skipped. */
export function decodeAgyRead(value: unknown): AgyRead {
  const command = 'agy_summaries'
  const fields = fieldsOf(command, value)
  const database = AGY_DATABASE.find((d) => d === fields['database'])
  if (database === undefined) throw new HostReplyError(command, 'database is not read, missing or unreadable')
  const raw = arrayField(command, fields, 'rows')
  const rows = raw.map(decodeAgyRow).filter((row): row is AgySummaryRow => row !== null)
  const reason = fields['reason']
  return {
    database,
    rows,
    reason: typeof reason === 'string' ? reason : null,
    copiedBytes: numberField(command, fields, 'copiedBytes'),
    copyMs: numberField(command, fields, 'copyMs'),
    queryMs: numberField(command, fields, 'queryMs'),
    skippedRows: numberField(command, fields, 'skippedRows') + (raw.length - rows.length),
  }
}

const ROOT_RUNNERS: readonly RootRunner[] = ['claude_code', 'codex', 'agy']

function decodeRoot(command: string, value: unknown): DefaultRoot {
  const fields = fieldsOf(command, value)
  const runner = ROOT_RUNNERS.find((r) => r === fields['runner'])
  if (runner === undefined) throw new HostReplyError(command, 'a root has an unknown runner')
  const path = pathOrNull(fields['path'])
  if (path === null) throw new HostReplyError(command, 'a root path is not absolute')
  return { runner, path, exists: booleanField(command, fields, 'exists') }
}

/** Checks `wsl_sources`'s reply. */
export function decodeWslSources(value: unknown): readonly WslSource[] {
  const command = 'wsl_sources'
  if (!Array.isArray(value)) throw new HostReplyError(command, 'not a list')
  return value.map((item: unknown) => {
    const fields = fieldsOf(command, item)
    const home = fields['home']
    return {
      distro: stringField(command, fields, 'distro'),
      home: typeof home === 'string' && home.startsWith('/') ? home : null,
      isDefault: booleanField(command, fields, 'isDefault'),
      running: booleanField(command, fields, 'running'),
      roots: arrayField(command, fields, 'roots').map((root) => decodeRoot(command, root)),
    }
  })
}

/** The WSL distros, the home of each running one, and its three default roots. */
export async function wslSources(invoke: Invoke = tauriInvoke): Promise<readonly WslSource[]> {
  return decodeWslSources(await invoke('wsl_sources'))
}

/** The default roots in this computer's home folder; none on Windows, whose roots come from WSL. */
export async function localRoots(invoke: Invoke = tauriInvoke): Promise<readonly DefaultRoot[]> {
  const command = 'local_roots'
  const value = await invoke(command)
  if (!Array.isArray(value)) throw new HostReplyError(command, 'not a list')
  return value.map((root: unknown) => decodeRoot(command, root))
}

const WSL_SHARE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)/i

/**
 * The host of a source root: a `\\wsl.localhost\<distro>\...` root is that distro (with the
 * home `wsl_sources` found for it); a root that starts with one `/` is on this computer, a
 * Mac; any other root is on the Windows disk. Null for a WSL
 * root whose distro is not running or gave no home.
 */
export function hostOfRoot(root: AbsPath, sources: readonly WslSource[]): SourceHost | null {
  const distro = WSL_SHARE.exec(root)?.[1]
  if (distro === undefined) return { kind: isLocalPath(root) ? 'local' : 'windows' }
  const found = sources.find((s) => s.distro.toLowerCase() === distro.toLowerCase())
  const home = found?.home ?? null
  if (found === undefined || home === null) return null
  return { kind: 'wsl', distro: found.distro, home }
}

interface Waiting {
  readonly cwd: AbsPath
  readonly resolve: (dir: GitLookup) => void
  readonly reject: (why: Error) => void
}

const errorOf = (thrown: unknown): Error => (thrown instanceof Error ? thrown : new Error(String(thrown)))

/**
 * The app's `ScanHost` for one source. `gitCommonDir` calls made in the same turn of the
 * event loop go to Rust as one batch, which is one `wsl.exe` start for a WSL source, and
 * each `cwd` is asked once. A failed batch rejects and is not remembered, so a later
 * call asks again.
 */
export class AppScanHost implements ScanHost {
  private readonly known = new Map<string, GitLookup>()
  private waiting: Waiting[] = []
  private flushQueued = false
  private lastAgy: AgyRead | null = null

  constructor(
    readonly source: SourceHost,
    private readonly invoke: Invoke = tauriInvoke,
    private readonly later: (run: () => void) => void = (run) => {
      setTimeout(run, 0)
    },
  ) {}

  gitCommonDir(cwd: AbsPath): Promise<GitLookup> {
    const known = this.known.get(cwd)
    if (known !== undefined) return Promise.resolve(known)
    return new Promise((resolve, reject) => {
      this.waiting.push({ cwd, resolve, reject })
      if (!this.flushQueued) {
        this.flushQueued = true
        this.later(() => {
          void this.flush()
        })
      }
    })
  }

  /** Asks for many `cwd`s at once; answers in the same order, and rejects when any could not be asked. */
  gitCommonDirs(cwds: readonly AbsPath[]): Promise<readonly GitLookup[]> {
    return Promise.all(cwds.map((cwd) => this.gitCommonDir(cwd)))
  }

  private async flush(): Promise<void> {
    const batch = this.waiting
    this.waiting = []
    this.flushQueued = false
    const cwds = [...new Set(batch.map((w) => w.cwd))]
    try {
      const reply = decodeGitBatch(await this.invoke('git_common_dirs', { source: this.source, cwds }), cwds.length)
      cwds.forEach((cwd, i) => {
        const answer = reply.dirs[i]
        if (answer !== undefined && answer !== false) this.known.set(cwd, answer)
      })
    } catch (thrown) {
      // Nothing is remembered, so a later call retries.
      const why = errorOf(thrown)
      for (const w of batch) w.reject(why)
      return
    }
    for (const w of batch) {
      const answer = this.known.get(w.cwd)
      if (answer === undefined) w.reject(new Error(`git could not be asked about ${w.cwd}`))
      else w.resolve(answer)
    }
  }

  async agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]> {
    const read = await this.readAgy(root)
    if (read === null) throw new Error('agy_summaries gave no usable reply: the database could not be read')
    if (read.database === 'unreadable') throw new Error(`agy_summaries: the database could not be read: ${read.reason ?? 'no reason given'}`)
    return read.rows
  }

  /** The whole reply, with the copy and query times; null when the command failed. */
  async readAgy(root: AbsPath): Promise<AgyRead | null> {
    try {
      this.lastAgy = decodeAgyRead(await this.invoke('agy_summaries', { root }))
    } catch {
      this.lastAgy = null
    }
    return this.lastAgy
  }

  /** The last `agy_summaries` reply, for a readout of its timing. */
  get lastAgyRead(): AgyRead | null {
    return this.lastAgy
  }
}
