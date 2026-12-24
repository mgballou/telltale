// The whole app in a browser over the made-up delivery logs, with the real reader in its worker.
// For looking at the delivery screen without the Windows build:
//
//   pnpm --filter runs dev
//   http://localhost:1420/test/delivery-preview/index.html
//
// `Add the fix` writes the logs that follow the refusal and rescans, as a new run would. The files
// are in memory, and no build includes this page. The logs are from November 2026, so choose the
// range All to see their dots.

import { FileAccessError, instant } from 'agent-logs'
import type { AbsPath } from 'agent-logs'
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from '../../src/App'
import '../../src/fonts/fonts.css'
import { serveBridge } from '../../src/reader/bridge'
import type { ReaderHostServices, SourceFolder } from '../../src/reader/bridge'
import { readerClient } from '../../src/reader/client'
import { workerTransport } from '../../src/reader/worker-transport'
import '../../src/styles/tokens.css'
import type { MadeLog } from '../delivery-fixtures'
import { CORRECTED, REFUSED, UNKNOWN } from '../delivery-fixtures'

const files = new Map<string, Uint8Array>()
const put = (logs: readonly MadeLog[]): void => {
  for (const log of logs) files.set(`/sample/${log.runner}/${log.path}`, new TextEncoder().encode(log.text))
}

const folders: readonly SourceFolder[] = [
  { path: '/sample/claude', runner: 'claude_code' },
  { path: '/sample/codex', runner: 'codex' },
]
const isFolder = (path: string): boolean => folders.some((f) => f.path === path) || [...files.keys()].some((f) => f.startsWith(`${path}/`))
const statOf = (path: string) => {
  const file = files.get(path)
  if (file === undefined && !isFolder(path)) return null
  return { isDirectory: file === undefined, sizeBytes: file?.byteLength ?? 0, mtimeMs: instant(1) }
}

const services: ReaderHostServices = {
  stat: (path) => Promise.resolve(statOf(path)),
  list(path) {
    if (!isFolder(path)) return Promise.reject(FileAccessError.notFound(path))
    const names = new Set([...files.keys()].flatMap((f) => (f.startsWith(`${path}/`) ? [f.slice(path.length + 1).split('/')[0] ?? ''] : [])))
    return Promise.resolve([...names].map((name) => ({ name, isDirectory: false, sizeBytes: 0, mtimeMs: 1, ...statOf(`${path}/${name}`) })))
  },
  read(path: AbsPath, offset, length) {
    const file = files.get(path)
    return file === undefined ? Promise.reject(FileAccessError.notFound(path)) : Promise.resolve(file.slice(offset, offset + length))
  },
  gitCommonDirs: (cwds) => Promise.resolve(cwds.map(() => null)),
  agySummaries: () => Promise.resolve([]),
  readSnapshot: () => Promise.resolve(new Uint8Array(0)),
  writeSnapshot: () => Promise.resolve(),
  sources: () => Promise.resolve(folders),
  onSources: () => () => undefined,
  readSourcesConfig: () => Promise.resolve(new Uint8Array(0)),
  writeSourcesConfig: () => Promise.resolve(),
  openFolder: () => Promise.resolve(folders),
  closeFolder: () => Promise.resolve(folders),
  sourceDefaults: () => Promise.resolve({ machineName: null, roots: [] }),
}

put([...REFUSED.logs, ...UNKNOWN.logs])
const worker = new Worker(new URL('../../src/reader/reader.worker.ts', import.meta.url), { type: 'module' })
serveBridge(worker, services, () => undefined)
const client = readerClient(workerTransport(worker))

function AddFix() {
  const [added, setAdded] = useState(false)
  return (
    <button
      type="button"
      disabled={added}
      className="fixed right-3 bottom-3 rounded-md border border-dashed border-rx-border-strong bg-rx-bar px-3 py-1 font-mono text-micro text-rx-dim"
      onClick={() => {
        put(CORRECTED.logs)
        setAdded(true)
        void client.rescanSources({ sourceIds: null, mode: 'incremental' })
      }}
    >
      {added ? 'Sample: fix added' : 'Sample: Add the fix'}
    </button>
  )
}

const root = document.getElementById('root')
if (root === null) throw new Error('Root element #root not found')
createRoot(root).render(
  <StrictMode>
    <App reader={{ client, onNote: () => () => undefined }} />
    <AddFix />
  </StrictMode>,
)
