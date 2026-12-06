// The WSL half of the `host` check: a Node `ScanHost` to hold the app's answers
// against. It reads your logs inside the distro, as `pnpm --filter scratch-report start` does,
// and runs git with `child_process`, as the scratch report's
// Node host does.
//
//   node scripts/app-check-m1/host-node.ts collect      # JSON report on stdout
//   node scripts/app-check-m1/host-node.ts fold         # stdin {cwds, dirs}; JSON roots out
//   node scripts/app-check-m1/host-node.ts agy-check    # quick_check of agy's live database
//
// Paths cross only the pipe to the check, which prints counts. Run `pnpm --filter
// agent-logs build` first: this loads the package's built `dist/`, typed from its source.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

type AgentLogs = typeof import('../../packages/agent-logs/src/index.ts')
type AgentLogsNode = typeof import('../../packages/agent-logs/src/node/index.ts')

const DIST = new URL('../../packages/agent-logs/dist/', import.meta.url)

async function loadAgentLogs(): Promise<{ logs: AgentLogs; node: AgentLogsNode }> {
  const logs = (await import(new URL('index.js', DIST).href)) as AgentLogs
  const node = (await import(new URL('node/index.js', DIST).href)) as AgentLogsNode
  return { logs, node }
}

export interface RunnerCwds {
  readonly files: number
  readonly heads: number
  /** Heads that recorded a `cwd`. */
  readonly withCwd: number
}

export interface CollectReport {
  readonly claude: RunnerCwds
  readonly codex: RunnerCwds
  readonly agy: {
    readonly dbRows: number
    /** `brain/<id>` folders: one per agy session on disk. */
    readonly brainSessions: number
    /** Of those, how many have a row in the database. */
    readonly brainWithRow: number
    readonly withCwd: number
    /** The ids of brain sessions with a row, to check the app returns each. */
    readonly brainIdsWithRow: readonly string[]
  }
  /** Every distinct `cwd`, in a stable order. */
  readonly cwds: readonly string[]
  /** git's answer for each `cwd`, from Node. */
  readonly nodeDirs: readonly (string | null)[]
  /** `projectRootOf` for each `cwd`, over Node's answers. */
  readonly nodeRoots: readonly string[]
  readonly readMs: number
  readonly nodeGitMs: number
}

export interface FoldRequest {
  readonly cwds: readonly string[]
  readonly dirs: readonly (string | null)[]
}

export interface FoldReport {
  readonly roots: readonly string[]
}

const BATCH = 16

async function mapBatched<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += BATCH) {
    out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))))
  }
  return out
}

async function filesUnder(root: string): Promise<string[]> {
  if (!existsSync(root)) return []
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
}

function gitCommonDir(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { timeout: 30_000 },
      (error, stdout) => {
        const dir = stdout.trim()
        resolve(error === null && dir.length > 0 ? dir : null)
      },
    )
  })
}

function foldAll(logs: AgentLogs, cwds: readonly string[], dirs: readonly (string | null)[]): string[] {
  return cwds.map((cwd, i) => {
    const dir = dirs[i] ?? null
    const common = dir !== null && logs.isAbsolutePath(dir) ? logs.absPath(dir) : null
    return logs.projectRootOf(logs.absPath(cwd), common)
  })
}

interface AgyRow {
  readonly id: string
  readonly cwd: string | null
}

function agyRows(dbPath: string): AgyRow[] {
  if (!existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries').all()
    return rows.flatMap((row) => {
      const { id, uris } = row
      if (typeof id !== 'string' || id.length === 0) return []
      let cwd: string | null = null
      try {
        const list: unknown = JSON.parse(typeof uris === 'string' ? uris : '[]')
        const first: unknown = Array.isArray(list) ? list[0] : undefined
        if (typeof first === 'string' && first.startsWith('file://')) cwd = fileURLToPath(first)
      } catch {
        cwd = null
      }
      return [{ id, cwd }]
    })
  } finally {
    db.close()
  }
}

async function collect(): Promise<CollectReport> {
  const { logs, node } = await loadAgentLogs()
  const files = node.nodeFileAccess()
  const home = homedir()
  const claudeRoot = join(home, '.claude', 'projects')
  const codexRoot = join(home, '.codex', 'sessions')
  const agyRoot = join(home, '.gemini', 'antigravity-cli')
  const started = performance.now()

  const cwdOf = (result: Awaited<ReturnType<AgentLogs['readCodexHeadFile']>>): string | null =>
    result.kind === 'head' && result.head.cwd.kind === 'read' ? result.head.cwd.value : null

  const claudeRelatives = (await filesUnder(claudeRoot))
    .map((path) => relative(claudeRoot, path).split(sep).join('/'))
    .filter((rel) => logs.claudeLogPathOf(rel) !== null)
  const claudeHeads = await mapBatched(claudeRelatives, (rel) =>
    logs.readClaudeHeadFile(files, logs.absPath(claudeRoot), rel),
  )
  const codexPaths = (await filesUnder(codexRoot)).filter((path) => logs.codexLogPathOf(path) !== null)
  const codexHeads = await mapBatched(codexPaths, (path) => logs.readCodexHeadFile(files, logs.absPath(path)))

  const rows = agyRows(join(agyRoot, 'conversation_summaries.db'))
  const rowIds = new Set(rows.map((r) => r.id))
  const brainDir = join(agyRoot, 'brain')
  const brainIds = existsSync(brainDir)
    ? (await readdir(brainDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
    : []
  const brainIdsWithRow = brainIds.filter((id) => rowIds.has(id))

  const claudeCwds = claudeHeads.map(cwdOf).filter((c): c is string => c !== null)
  const codexCwds = codexHeads.map(cwdOf).filter((c): c is string => c !== null)
  const agyCwds = rows.map((r) => r.cwd).filter((c): c is string => c !== null)
  const cwds = [...new Set([...claudeCwds, ...codexCwds, ...agyCwds])]
    .filter((c) => logs.isAbsolutePath(c))
    .sort()
  const readMs = performance.now() - started

  const gitStarted = performance.now()
  const nodeDirs = await mapBatched(cwds, gitCommonDir)
  const nodeGitMs = performance.now() - gitStarted

  const tally = (heads: readonly unknown[], withCwd: number, filesSeen: number): RunnerCwds => ({
    files: filesSeen,
    heads: heads.length,
    withCwd,
  })
  return {
    claude: tally(claudeHeads, claudeCwds.length, claudeRelatives.length),
    codex: tally(codexHeads, codexCwds.length, codexPaths.length),
    agy: {
      dbRows: rows.length,
      brainSessions: brainIds.length,
      brainWithRow: brainIdsWithRow.length,
      withCwd: agyCwds.length,
      brainIdsWithRow,
    },
    cwds,
    nodeDirs,
    nodeRoots: foldAll(logs, cwds, nodeDirs),
    readMs,
    nodeGitMs,
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

function isFoldRequest(value: unknown): value is FoldRequest {
  if (typeof value !== 'object' || value === null) return false
  const cwds: unknown = Reflect.get(value, 'cwds')
  const dirs: unknown = Reflect.get(value, 'dirs')
  return (
    Array.isArray(cwds) &&
    Array.isArray(dirs) &&
    cwds.length === dirs.length &&
    cwds.every((c) => typeof c === 'string') &&
    dirs.every((d) => d === null || typeof d === 'string')
  )
}

async function fold(): Promise<FoldReport> {
  const { logs } = await loadAgentLogs()
  const request: unknown = JSON.parse(await readStdin())
  if (!isFoldRequest(request)) throw new Error('fold wants {cwds, dirs} of equal length on stdin')
  return { roots: foldAll(logs, request.cwds, request.dirs) }
}

/** SQLite's own check of agy's live database, after the app read its copy. */
function agyCheck(): { readonly quickCheck: string } {
  const dbPath = join(homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db')
  if (!existsSync(dbPath)) return { quickCheck: 'no database' }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('PRAGMA quick_check').get()
    const value: unknown = row === undefined ? undefined : Object.values(row)[0]
    return { quickCheck: typeof value === 'string' ? value : JSON.stringify(row) }
  } finally {
    db.close()
  }
}

const mode = process.argv[2]
const result =
  mode === 'collect' ? await collect() : mode === 'fold' ? await fold() : mode === 'agy-check' ? agyCheck() : null
if (result === null) {
  process.stderr.write('usage: node scripts/app-check-m1/host-node.ts collect|fold|agy-check\n')
  process.exitCode = 2
} else {
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
