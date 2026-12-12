// "Keep a copy" end to end on the fictional corpus, until the Sources screen has its panel:
// estimate, copy with never-copy patterns, add a pattern and delete what it matches, then prune
// an original and open its run from the copy.
//
//   node scripts/app-check-m2/corpus.ts --out <folder> --spec-dataset
//   pnpm --filter scratch-report storage <corpus folder> <storage folder>
//
// It deletes one run's logs from the corpus, so it runs on nothing but a folder the corpus
// writer made, and it wants a storage folder that is not there yet.

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { absPath, copyPlanOf, CopyStore, instant, ScanIndex, sourceId, StorageGuardError, withStoredCopies } from 'agent-logs'
import type { CopyPlan, CopyProgress, ScanHost, Source, StorageHome } from 'agent-logs'
import { nodeFileAccess, nodeStorageDisk } from 'agent-logs/node'

interface CorpusRoot {
  readonly source: string
  readonly runner: Source['runner']
  readonly path: string
}

const isRoot = (v: unknown): v is CorpusRoot => typeof v === 'object' && v !== null && 'source' in v && 'runner' in v && 'path' in v

/** The roots `corpus.json` lists. */
function rootsOf(corpusFile: unknown): readonly CorpusRoot[] {
  if (typeof corpusFile !== 'object' || corpusFile === null || !('roots' in corpusFile)) throw new Error('corpus.json lists no roots')
  const { roots } = corpusFile
  if (!Array.isArray(roots) || !roots.every(isRoot)) throw new Error('corpus.json lists no roots')
  return roots
}

const say = (line: string): void => {
  process.stdout.write(`${line}\n`)
}
const num = (n: number): string => n.toLocaleString('en-US')
const bytesOf = (n: number): string => `${num(n)} bytes (${(n / 1e6).toFixed(2)} MB)`

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

async function timed<T>(step: () => T | Promise<T>): Promise<{ readonly value: T; readonly ms: string }> {
  const start = performance.now()
  const value = await step()
  return { value, ms: `${String(Math.round(performance.now() - start))} ms` }
}

async function main(argv: readonly string[]): Promise<number> {
  const [corpusArg, storageArg] = argv
  if (corpusArg === undefined || storageArg === undefined || !existsSync(join(corpusArg, 'corpus.json')) || existsSync(storageArg)) {
    process.stderr.write('usage: storage <folder written by corpus.ts> <storage folder that does not exist yet>\n')
    return 2
  }
  const corpus = resolve(corpusArg)
  const storage = absPath(resolve(storageArg))
  const roots = rootsOf(JSON.parse(readFileSync(join(corpus, 'corpus.json'), 'utf8')))

  const sources: readonly Source[] = roots.map((root, i) => ({
    id: sourceId(`src-${String(i)}`),
    label: root.source,
    runner: root.runner,
    rootPath: absPath(join(corpus, root.path)),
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
  }))
  // Each of the corpus's machines is a home of its own.
  const homes: readonly StorageHome[] = [...new Set(roots.map((r) => r.source))].map((name) => ({ folder: `home-${name}`, path: absPath(join(corpus, name)) }))
  const host: ScanHost = { gitCommonDir: () => Promise.resolve(null), agySummaries: () => Promise.resolve([]) }
  const files = nodeFileAccess()
  const now = instant(Date.now())

  const index = ScanIndex.fromSnapshot(null)
  const scan = await timed(() => index.update(files, host, sources, { now, mode: 'full' }))
  say(`scan: ${num(index.entries().length)} runs, ${num(index.snapshot().files.length)} log files, ${scan.ms}`)

  const plan = async (patterns: readonly string[]): Promise<CopyPlan> => {
    const { value, ms } = await timed(() => copyPlanOf(index.snapshot(), sources, homes, patterns))
    say(
      `estimate, never copy [${patterns.join(', ')}]: ${num(value.files.length)} files, ${bytesOf(value.estimatedCopyBytes)}; ` +
        `matched ${num(value.excluded.files)} files, ${bytesOf(value.excluded.bytes)}; folder unknown ${num(value.unchecked.files)}; ${ms}`,
    )
    return value
  }
  await plan([])
  const never = await plan(['mobile'])
  say(`storage folder written by estimating: ${existsSync(storage) ? 'yes' : 'no'}`)

  const store = await CopyStore.open(nodeStorageDisk(), storage)
  const events: CopyProgress[] = []
  const copy = await timed(() => store.copy(files, never, { clock: () => performance.now(), onProgress: (p) => events.push(p) }))
  const onDisk = (): number => filesUnder(storage).filter((p) => !p.endsWith('manifest.json')).reduce((n, p) => n + statSync(p).size, 0)
  say(`copy: ${num(copy.value.copiedFiles)} files, ${bytesOf(copy.value.copiedBytes)}, ${num(copy.value.skipped.length)} skipped, ${copy.ms}`)
  say(`copy-progress: ${String(events.length)} events, first ${JSON.stringify(events[0])}, last ${JSON.stringify(events.at(-1))}`)
  say(`stored: ${bytesOf(store.storedCopyBytes)}; on disk ${bytesOf(onDisk())}; the estimate ${store.storedCopyBytes === never.estimatedCopyBytes ? 'is exact' : 'DIFFERS'}`)
  say(`stored copies matching [mobile]: ${num(store.matching(['mobile'], index.snapshot()).files)}`)

  const again = await timed(() => store.copy(files, never))
  say(`second pass: ${num(again.value.copiedFiles)} files copied, ${again.ms}`)

  const added = store.matching(['mobile', 'docs-site'], index.snapshot())
  say(`new pattern docs-site matches ${num(added.files)} stored copies, ${bytesOf(added.bytes)}; nothing deleted yet: ${bytesOf(store.storedCopyBytes)} stored`)
  const before = store.storedCopyBytes
  const gone = await timed(() => store.remove(added.stored))
  say(`delete: ${num(gone.value.files)} files, ${bytesOf(gone.value.bytes)}, ${gone.ms}`)
  say(`stored now: ${bytesOf(store.storedCopyBytes)}, down ${num(before - store.storedCopyBytes)}; on disk ${bytesOf(onDisk())}; still matching: ${num(store.matching(['mobile', 'docs-site']).files)}`)

  try {
    await store.remove(['../corpus.json'])
    say('delete ../corpus.json: NOT REFUSED')
  } catch (thrown) {
    if (!(thrown instanceof StorageGuardError)) throw thrown
    say(`delete ../corpus.json: ${thrown.message}`)
  }

  // A run with sub-agent files, so the copy has meta files to give back.
  const run = index.entries().find((e) => e.runner === 'claude_code' && e.projectName === 'web-app' && e.fileFingerprints.length > 1)
  if (run === undefined) throw new Error('no web-app run with sub-agent files in this corpus')
  const open = async (): Promise<string> => {
    const opened = await index.openRun(withStoredCopies(files, store), host, run.runId, sources, { now })
    return opened.kind === 'open' ? `${num(opened.record.steps.length)} steps, ${num(opened.record.subAgents.length)} sub-agents, ${num(opened.record.turns.length)} turns` : opened.kind
  }
  say(`a web-app run with its original there: ${await open()}`)
  for (const file of run.fileFingerprints) rmSync(file.path)
  const rescan = await index.update(withStoredCopies(files, store), host, sources, { now, mode: 'incremental' })
  say(`pruned its ${num(run.fileFingerprints.length)} log files and rescanned: ${num(rescan.removedRunIds.length)} runs removed`)
  say(`the same run from its copy: ${await open()}`)
  return 0
}

process.exitCode = await main(process.argv.slice(2))
