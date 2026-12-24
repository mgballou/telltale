/**
 * `--index`: a scan of all three roots through `ScanIndex`.
 *
 * Loads the snapshot (default `~/.cache/runs-scratch/index.json`), brings it
 * up to date, prints progress and counts, and saves it. The package never
 * writes; this file does. It prints counts, sizes and timings only: no title,
 * prompt, path or project name from a log reaches the output.
 */

import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  absPath,
  instant,
  PRICES_VERSION,
  ScanIndex,
  scanIndexSnapshotOf,
  sourceId,
  sumCostEstimates,
  type AbsPath,
  type AgySummaryRow,
  type CostEstimate,
  type FileAccess,
  type FileProblem,
  type RunnerKind,
  type ScanHost,
  type ScanIndexSnapshot,
  type ScanProgress,
  type ScanUpdate,
  type Source,
} from 'agent-logs'
import { AGY_SUMMARIES_FILE, readAgySummaries } from 'agent-logs/node'

export interface IndexArgs {
  readonly claude: string
  readonly codex: string
  readonly agy: string
  readonly indexFile: string
  readonly full: boolean
}

/** `FileAccess` that counts what it reads, by file, so the report can say how many files a scan opened. */
function countingAccess(inner: FileAccess): FileAccess & { readonly paths: Set<string>; bytes: number } {
  const counted = {
    paths: new Set<string>(),
    bytes: 0,
    stat: (path: AbsPath) => inner.stat(path),
    list: (dir: AbsPath) => inner.list(dir),
    async readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array> {
      const bytes = await inner.readRange(path, offset, length)
      counted.paths.add(path)
      counted.bytes += bytes.length
      return bytes
    },
  }
  return counted
}

/** The Node host: `git` through `child_process`, `agy` rows through `readAgySummaries`. */
function nodeHost(): ScanHost & { gitCalls: number } {
  const host = {
    gitCalls: 0,
    gitCommonDir(cwd: AbsPath): Promise<AbsPath | null> {
      host.gitCalls += 1
      return new Promise((resolve) => {
        execFile(
          'git',
          ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
          { timeout: 10_000 },
          (error, stdout) => {
            const out = stdout.trim()
            resolve(error === null && out.length > 0 ? absPath(out) : null)
          },
        )
      })
    },
    agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]> {
      const path = join(root, AGY_SUMMARIES_FILE)
      const read = readAgySummaries(path)
      if (read.kind === 'read') return Promise.resolve(read.rows)
      return existsSync(path) ? Promise.reject(new Error(read.why)) : Promise.resolve([])
    },
  }
  return host
}

const source = (id: string, runner: RunnerKind, rootPath: string): Source => ({
  id: sourceId(id),
  label: 'This PC',
  runner,
  rootPath: absPath(rootPath),
  fileCount: 0,
  totalBytes: 0,
  minStartedAt: null,
  maxEndedAt: null,
  lastScannedAt: null,
  malformedLineCount: 0,
  unreadableFileCount: 0,
  unknownEventCount: 0,
  hasRecoveredHistory: false,
  status: 'ok',
  hasPlanWindow: false,
})

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const secs = (ms: number): string => `${(ms / 1000).toFixed(2)}s`

const dollarsOf = (cost: CostEstimate): string => {
  switch (cost.kind) {
    case 'priced':
      return `$${cost.dollars.toFixed(2)}`
    case 'unpriced':
      return `$${(cost.partialDollars ?? 0).toFixed(2)}+ (${String(cost.unpricedModels.length)} models unpriced)`
    case 'unmeasured':
      return 'unmeasured'
  }
}

export interface Loaded {
  readonly snapshot: ScanIndexSnapshot | null
  readonly bytes: number
  readonly parseMs: number
  readonly why: string
}

async function loadSnapshot(path: string): Promise<Loaded> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return { snapshot: null, bytes: 0, parseMs: 0, why: 'no snapshot' }
  }
  const start = performance.now()
  try {
    const snapshot = scanIndexSnapshotOf(JSON.parse(text))
    return { snapshot, bytes: Buffer.byteLength(text), parseMs: performance.now() - start, why: snapshot === null ? 'not a snapshot' : 'loaded' }
  } catch {
    return { snapshot: null, bytes: Buffer.byteLength(text), parseMs: performance.now() - start, why: 'not JSON' }
  }
}

function progressPrinter(): (p: ScanProgress) => void {
  let lastLine = 0
  return (p) => {
    const now = performance.now()
    const done = p.filesTotal !== null && p.filesDone === p.filesTotal && p.bytesDone === p.bytesTotal
    if (!done && now - lastLine < 1000) return
    lastLine = now
    const files = p.filesTotal === null ? `${String(p.filesDone)} files` : `${String(p.filesDone)}/${String(p.filesTotal)} files`
    const bytes = p.bytesTotal === null ? '' : `, ${mb(p.bytesDone)}/${mb(p.bytesTotal)} read`
    console.log(`  progress ${p.sourceId}: ${files}${bytes}, ${String(p.runsIndexed)} runs`)
  }
}

/** One pass of `ScanIndex.update` over the three roots, with what it read. */
export interface IndexPass {
  readonly index: ScanIndex
  readonly update: ScanUpdate
  readonly loaded: Loaded
  readonly scanMs: number
  readonly filesRead: number
  readonly bytesRead: number
  readonly gitCalls: number
}

/** Load the snapshot, bring the index up to date, and return it unsaved. */
export async function updateIndex(
  inner: FileAccess,
  args: IndexArgs,
  onProgress: (p: ScanProgress) => void = progressPrinter(),
): Promise<IndexPass> {
  const loaded = await loadSnapshot(args.indexFile)
  const index = ScanIndex.fromSnapshot(loaded.snapshot)
  const files = countingAccess(inner)
  const host = nodeHost()
  const sources = [
    source('claude-local', 'claude_code', args.claude),
    source('codex-local', 'codex', args.codex),
    source('agy-local', 'agy', args.agy),
  ]
  const scanStart = performance.now()
  const update = await index.update(files, host, sources, {
    now: instant(Date.now()),
    mode: args.full ? 'full' : 'incremental',
    verifyCopyContents: false,
    onProgress,
    clock: () => performance.now(),
  })
  return {
    index,
    update,
    loaded,
    scanMs: performance.now() - scanStart,
    filesRead: files.paths.size,
    bytesRead: files.bytes,
    gitCalls: host.gitCalls,
  }
}

/** Write the snapshot through a temp file and rename, so a killed run never leaves half a file. */
export async function saveSnapshot(index: ScanIndex, path: string): Promise<{ readonly bytes: number; readonly ms: number }> {
  const start = performance.now()
  const text = JSON.stringify(index.snapshot())
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  await writeFile(temp, text)
  await rename(temp, path)
  return { bytes: Buffer.byteLength(text), ms: performance.now() - start }
}

export async function runIndexReport(inner: FileAccess, args: IndexArgs): Promise<void> {
  const total = performance.now()
  const pass = await updateIndex(inner, args)
  const { index, update, loaded, scanMs } = pass
  const format = loaded.snapshot === null ? 'none' : String(loaded.snapshot.format)
  console.log(`scratch report --index (${args.full ? 'full' : 'incremental'})`)
  console.log(
    `snapshot: ${loaded.why}, ${mb(loaded.bytes)} (${String(loaded.bytes)} bytes), JSON parse ${secs(loaded.parseMs)}, format ${format}, ${String(index.entries().length)} entries kept`,
  )
  if (loaded.snapshot !== null && loaded.snapshot.pricesVersion !== PRICES_VERSION) {
    console.log(
      `repriced on load: ${String(index.repricedOnLoad)} entries (prices ${loaded.snapshot.pricesVersion} -> ${PRICES_VERSION})`,
    )
  }

  const entries = index.entries()
  const byRunner = new Map<RunnerKind, number>()
  for (const e of entries) byRunner.set(e.runner, (byRunner.get(e.runner) ?? 0) + 1)
  const problems = new Map<FileProblem['kind'], number>()
  for (const p of update.problems) problems.set(p.problem.kind, (problems.get(p.problem.kind) ?? 0) + 1)
  const projects = index.projects()
  let folded = 0
  for (const p of projects) for (const cwd of p.worktreePaths) if (cwd !== p.repoRoot) folded += 1

  console.log(`scan: ${secs(scanMs)}`)
  console.log(`files read: ${String(pass.filesRead)} (${mb(pass.bytesRead)})`)
  console.log(
    `runs: ${String(entries.length)} (Claude Code ${String(byRunner.get('claude_code') ?? 0)}, Codex ${String(byRunner.get('codex') ?? 0)}, Antigravity ${String(byRunner.get('agy') ?? 0)})`,
  )
  console.log(
    `changed: ${String(update.changedRunIds.length)} runs, removed: ${String(update.removedRunIds.length)} runs, projects touched: ${String(update.changedProjectIds.length)}`,
  )
  console.log(
    `projects: ${String(projects.length)}; cwds folded into another project: ${String(folded)}; git calls: ${String(pass.gitCalls)}`,
  )
  console.log(
    `problems: ${update.problems.length === 0 ? 'none' : [...problems].map(([k, n]) => `${k} ${String(n)}`).join(', ')}`,
  )
  const costed = entries.filter((e) => e.costEstimate.kind !== 'unmeasured')
  console.log(`est. ${dollarsOf(sumCostEstimates(costed.map((e) => e.costEstimate)))} over ${String(costed.length)} runs`)
  console.log(`warm runs held: ${String(index.warmRuns)}`)

  const saved = await saveSnapshot(index, args.indexFile)
  console.log(`snapshot saved: ${mb(saved.bytes)} (${String(saved.bytes)} bytes) in ${secs(saved.ms)}`)
  console.log(`elapsed: ${secs(performance.now() - total)}`)
}
