// Smoke check run under Windows Node 26 (which strips TypeScript types) against
// the WebView2 DevTools port of a running runs.exe. It reads the title, the
// top-left app name and the profile folders, saves a PNG and prints one JSON line.
// `scripts/app-check.mjs` replaces this with named checks.

import { writeFileSync } from 'node:fs'

interface CdpTarget {
  readonly type: string
  readonly webSocketDebuggerUrl: string
}

interface CdpSession {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
  close(): void
}

interface ShellState {
  readonly title: string
  readonly appNameText: string | null
  readonly shellStatus: string | null
  readonly profileMode: string | null
  readonly profileDataDir: string | null
  readonly firstPaintMs: number | null
}

interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function parseArgs(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    const val = argv[i + 1]
    if (key?.startsWith('--') !== true || val === undefined) {
      throw new Error(`Invalid arguments: ${argv.join(' ')}`)
    }
    out.set(key.slice(2), val)
  }
  return out
}

function isPageTarget(value: unknown): value is CdpTarget {
  return isRecord(value) && value['type'] === 'page' && typeof value['webSocketDebuggerUrl'] === 'string'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForTarget(port: number, timeoutMs: number): Promise<CdpTarget> {
  const deadline = Date.now() + timeoutMs
  const url = `http://127.0.0.1:${String(port)}/json`
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) {
        const targets: unknown = await res.json()
        const page = Array.isArray(targets) ? targets.find(isPageTarget) : undefined
        if (page !== undefined) return page
      }
    } catch {
      // WebView2 is still starting.
    }
    await sleep(150)
  }
  throw new Error(`Timed out waiting for a WebView2 DevTools target on port ${String(port)}`)
}

function openSession(wsUrl: string): Promise<CdpSession> {
  return new Promise((resolveSession, rejectSession) => {
    const ws = new WebSocket(wsUrl)
    let nextId = 1
    const pending = new Map<number, Pending>()

    ws.addEventListener('open', () => {
      resolveSession({
        call(method, params = {}) {
          const id = nextId++
          return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject })
            ws.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          ws.close()
        },
      })
    })

    ws.addEventListener('message', (event) => {
      const msg: unknown = JSON.parse(String(event.data))
      if (!isRecord(msg) || typeof msg['id'] !== 'number') return
      const id = msg['id']
      const entry = pending.get(id)
      if (entry === undefined) return
      pending.delete(id)
      if (msg['error'] !== undefined) entry.reject(new Error(JSON.stringify(msg['error'])))
      else entry.resolve(msg['result'])
    })

    ws.addEventListener('error', () => {
      rejectSession(new Error(`DevTools WebSocket error at ${wsUrl}`))
    })
  })
}

function isShellState(value: unknown): value is ShellState {
  return isRecord(value) && typeof value['title'] === 'string'
}

const READ_STATE = `(() => {
  const text = (id) => document.querySelector('[data-testid="' + id + '"]')?.textContent ?? null;
  const marks = performance.getEntriesByName('runs:first-paint');
  return {
    title: document.title,
    appNameText: text('app-name'),
    shellStatus: text('shell-status'),
    profileMode: text('profile-mode'),
    profileDataDir: text('profile-data-dir'),
    firstPaintMs: marks.length > 0 ? Math.round(marks[0].startTime * 100) / 100 : null,
  };
})()`

async function readState(cdp: CdpSession, timeoutMs: number): Promise<ShellState> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await cdp.call('Runtime.evaluate', { expression: READ_STATE, returnByValue: true })
    const value = isRecord(res) && isRecord(res['result']) ? res['result']['value'] : undefined
    if (isShellState(value) && value.appNameText !== null && value.profileMode !== null) {
      return value
    }
    await sleep(100)
  }
  throw new Error('The app name or profile info did not appear before the timeout')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const port = Number(args.get('port'))
  const screenshotPath = args.get('screenshot')
  if (!Number.isInteger(port) || screenshotPath === undefined) {
    throw new Error('Usage: node smoke-cdp.ts --port <n> --screenshot <path>')
  }

  const target = await waitForTarget(port, 30_000)
  const cdp = await openSession(target.webSocketDebuggerUrl)
  try {
    await cdp.call('Runtime.enable')
    await cdp.call('Page.enable')
    const state = await readState(cdp, 15_000)
    const shot = await cdp.call('Page.captureScreenshot', { format: 'png' })
    if (!isRecord(shot) || typeof shot['data'] !== 'string') {
      throw new Error('Page.captureScreenshot returned no image data')
    }
    writeFileSync(screenshotPath, Buffer.from(shot['data'], 'base64'))
    process.stdout.write(`${JSON.stringify(state)}\n`)
  } finally {
    cdp.close()
  }
}

await main()
