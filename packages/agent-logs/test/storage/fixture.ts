/**
 * A made-up home folder on the real disk, for the storage tests: the fictional fixture runs
 * where each runner writes them, a second Claude Code run in an invented client folder, and an
 * empty storage folder beside it. Everything is under a temp folder that `dispose` removes.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { AgySummaryRow } from '../../src/agy-head.js'
import type { FileAccess } from '../../src/file-access.js'
import { nodeFileAccess } from '../../src/node/file-access-node.js'
import type { AbsPath, RunId } from '../../src/primitives.js'
import { absPath, instant, runId, sourceId } from '../../src/primitives.js'
import type { ScanHost } from '../../src/scan-index.js'
import { ScanIndex } from '../../src/scan-index.js'
import type { Source } from '../../src/types/source.js'

const FIXTURES = fileURLToPath(new URL('../../fixtures/runs', import.meta.url))

export const REPO = '/home/dev/projects/example-app'
export const CLIENT = '/home/dev/projects/acme-client'
export const SLUG = '-home-dev-projects-example-app'
/** The slug says nothing of the client, so only the session's `cwd` can catch this run. */
export const CLIENT_SLUG = '-home-dev-projects-other'
export const MAIN_ID = '00000000-0000-4000-8000-000000000101'
export const CLIENT_ID = '00000000-0000-4000-8000-000000000301'

export const CLAUDE_MAIN: RunId = runId(`claude_code:${MAIN_ID}`)
export const CLAUDE_CLIENT: RunId = runId(`claude_code:${CLIENT_ID}`)
export const CODEX_RUN: RunId = runId('codex:00000000-0000-4000-8000-0000000000d1')
export const AGY_RUN: RunId = runId('agy:00000000-0000-4000-8000-0000000000e1')

export const NOW = instant(Date.parse('2026-11-30T12:00:00Z'))

export const AGY_ROWS: readonly AgySummaryRow[] = [
  { conversationId: '00000000-0000-4000-8000-0000000000e1', workspaceUris: [`file://${REPO}`], parentConversationId: '', nestingDepth: 0, agentName: '' },
  { conversationId: '00000000-0000-4000-8000-0000000000e2', workspaceUris: [`file://${REPO}`], parentConversationId: '00000000-0000-4000-8000-0000000000e1', nestingDepth: 1, agentName: 'research' },
]

/** A host whose Antigravity summaries are `rows`. */
export const hostWith = (rows: readonly AgySummaryRow[]): ScanHost => ({
  gitCommonDir: () => Promise.resolve(null),
  agySummaries: () => Promise.resolve(rows),
})

export const host: ScanHost = hostWith(AGY_ROWS)

export function filesUnder(dir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? filesUnder(path) : [path]
    })
    .sort()
}

export const bytesUnder = (dir: string): number => filesUnder(dir).reduce((n, path) => n + statSync(path).size, 0)

const source = (id: string, runner: Source['runner'], rootPath: string): Source => ({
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

export interface World {
  readonly temp: string
  readonly home: AbsPath
  /** The app's storage folder; not made yet. */
  readonly storage: AbsPath
  readonly claude: string
  readonly codex: string
  readonly agy: string
  readonly sources: readonly Source[]
  scan(index?: ScanIndex, options?: { readonly host?: ScanHost; readonly verifyCopyContents?: boolean; readonly files?: FileAccess }): Promise<ScanIndex>
  dispose(): void
}

export function world(): World {
  const temp = mkdtempSync(join(tmpdir(), 'agent-logs-storage-'))
  const home = join(temp, 'home', 'dev')
  const claude = join(home, '.claude', 'projects')
  const codex = join(home, '.codex', 'sessions')
  const agy = join(home, '.gemini', 'antigravity-cli')
  for (const [from, to] of [['claude', claude], ['codex', codex], ['agy', agy]] as const) {
    mkdirSync(to, { recursive: true })
    cpSync(join(FIXTURES, from), to, { recursive: true })
  }
  const main = readFileSync(join(FIXTURES, 'claude', SLUG, `${MAIN_ID}.jsonl`), 'utf8')
  mkdirSync(join(claude, CLIENT_SLUG), { recursive: true })
  writeFileSync(join(claude, CLIENT_SLUG, `${CLIENT_ID}.jsonl`), main.replaceAll(MAIN_ID, CLIENT_ID).replaceAll(REPO, CLIENT))
  const sources = [source('claude-local', 'claude_code', claude), source('codex-local', 'codex', codex), source('agy-local', 'agy', agy)]
  return {
    temp,
    home: absPath(home),
    storage: absPath(join(temp, 'app', 'storage')),
    claude,
    codex,
    agy,
    sources,
    async scan(index = ScanIndex.fromSnapshot(null), { host: scanHost = host, verifyCopyContents = true, files = nodeFileAccess() } = {}) {
      await index.update(files, scanHost, sources, { now: NOW, mode: 'incremental', verifyCopyContents })
      return index
    },
    dispose() {
      rmSync(temp, { recursive: true, force: true })
    },
  }
}
