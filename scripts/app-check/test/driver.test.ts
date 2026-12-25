// The real driver.ts against a stand-in app (a shell script) and a stand-in playwright-core.

import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { parseEvent } from '../events.ts'
import type { DriverEvent } from '../events.ts'
import { connectUnlessExited, startApp } from '../launch.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'runs-driver-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function fakeApp(body: string): string {
  const path = join(root, 'runs.exe')
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

/** Run the driver on the smoke check; `chromium` is the body of the stand-in `connectOverCDP`. */
function drive(app: string, chromium: string, recordSeconds: number | null = null): { status: number | null; events: DriverEvent[]; ms: number } {
  const playwright = join(root, 'playwright')
  const core = join(playwright, 'node_modules', 'playwright-core')
  mkdirSync(core, { recursive: true })
  writeFileSync(join(playwright, 'package.json'), '{}')
  writeFileSync(join(core, 'index.js'), `exports.chromium = { connectOverCDP: async () => { ${chromium} } }`)
  const jobPath = join(root, 'job.json')
  writeFileSync(jobPath, JSON.stringify({
    check: 'smoke',
    exe: app,
    profile: join(root, 'profile'),
    outDir: join(root, 'out'),
    recordSeconds,
    timeoutSeconds: 20,
    keepProfile: false,
    playwrightDir: playwright,
    session: 1,
  }))
  const t0 = Date.now()
  const child = spawnSync(process.execPath, ['--experimental-strip-types', join(HERE, '..', 'driver.ts'), jobPath], {
    encoding: 'utf8',
    timeout: 40_000,
  })
  const events = child.stdout.split('\n').map(parseEvent).filter((e) => e !== null)
  return { status: child.status, events, ms: Date.now() - t0 }
}

function failure(events: readonly DriverEvent[]): { name: string; error: string } {
  for (const event of events) {
    if (event.kind === 'step' && !event.ok) return event
  }
  throw new Error(`no failed step in ${JSON.stringify(events)}`)
}

describe('a stand-in app that exits at once', () => {
  it('ends the DevTools wait with the exit code, the session, free memory and the app’s own words', () => {
    const app = fakeApp('echo "thread main panicked: Invalid window handle" >&2\nexit 101')
    const run = drive(app, "throw new Error('connect ECONNREFUSED')")
    const failed = failure(run.events)
    expect(failed.name).toBe('connect over DevTools')
    expect(failed.error).toMatch(/^runs\.exe exited with code 101 before the check finished/)
    expect(failed.error).toMatch(/Windows session 1; .*free memory [\d.]+ GB/)
    expect(run.events).toContainEqual({ kind: 'info', name: 'app stderr', value: 'thread main panicked: Invalid window handle' })
    expect(readFileSync(join(root, 'out', 'app-stderr.log'), 'utf8')).toContain('Invalid window handle')
    expect(run.events.at(-1)).toEqual({ kind: 'done', ok: false })
    expect(run.ms).toBeLessThan(10_000)
  }, 60_000)

  it('ends a check that was already running', () => {
    const page = 'const page = { setDefaultTimeout() {}, getByTestId: () => ({ textContent: () => new Promise(() => {}) }), screenshot: async () => { throw new Error("closed") } }'
    const run = drive(fakeApp('sleep 1\nexit 7'), `${page}; return { contexts: () => [{ pages: () => [page] }], close: async () => {} }`)
    expect(failure(run.events).error).toMatch(/runs\.exe exited with code 7/)
    expect(run.status).toBe(1)
    expect(run.events.at(-1)).toEqual({ kind: 'done', ok: false })
  }, 60_000)

  it('gives the exit code when a step fails on the closed window first', () => {
    // The page rejects as the window closes, and the app exits 0.3 s later.
    const closed = "() => new Promise((_, reject) => { setTimeout(() => reject(new Error('Target page, context or browser has been closed')), 300) })"
    const page = `const page = { setDefaultTimeout() {}, getByTestId: () => ({ textContent: ${closed} }), screenshot: async () => { throw new Error('closed') } }`
    const app = fakeApp(`while [ ! -e "${join(root, 'attached')}" ]; do sleep 0.05; done\nsleep 0.6\nexit 7`)
    const run = drive(app, `${page}; require('node:fs').writeFileSync('${join(root, 'attached')}', ''); return { contexts: () => [{ pages: () => [page] }], close: async () => {} }`)
    expect(failure(run.events).error).toBe('Target page, context or browser has been closed')
    expect(run.events).toContainEqual({ kind: 'info', name: 'app', value: 'runs.exe exited with code 7 before the check finished' })
    expect(run.events.at(-1)).toEqual({ kind: 'done', ok: false })
  }, 60_000)

  it('ends without waiting for a timer the check still holds', () => {
    const run = drive(fakeApp('exit 7'), "setTimeout(() => {}, 20_000); throw new Error('connect ECONNREFUSED')")
    expect(run.status).toBe(1)
    expect(run.events.at(-1)).toEqual({ kind: 'done', ok: false })
    expect(run.ms).toBeLessThan(10_000)
  }, 60_000)
})

describe('stopping the app on Windows', () => {
  const platform = process.platform
  const path = process.env['PATH']
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    process.env['PATH'] = path
  })

  it('kills a running app by pid, and never the pid of one that has exited', async () => {
    const killed = join(root, 'killed')
    const taskkill = join(root, 'taskkill.exe')
    writeFileSync(taskkill, `#!/bin/sh\necho "$2" >> "${killed}"\nkill -9 "$2"\n`)
    chmodSync(taskkill, 0o755)
    process.env['PATH'] = `${root}:${path ?? ''}`
    const app = startApp(fakeApp('exec sleep 30'), process.env, join(root, 'stderr.log'))
    Object.defineProperty(process, 'platform', { value: 'win32' })
    app.kill()
    expect(readFileSync(killed, 'utf8')).toBe(`${String(app.pid)}\n`)
    await expect(app.exited).rejects.toThrow('signal SIGKILL')
    app.kill()
    expect(readFileSync(killed, 'utf8')).toBe(`${String(app.pid)}\n`)
  })
})

describe('an app that goes while it is being recorded', () => {
  it('still gets its failed step when a frame cannot be acknowledged', () => {
    // The ack fails as it does when the window closes under it.
    const cdp = "const cdp = { on: (name, frame) => setTimeout(() => frame({ data: '', sessionId: 1 }), 300), send: async (method) => { if (method === 'Page.screencastFrameAck') throw new Error('Target closed') } }"
    const page = "const page = { setDefaultTimeout() {}, context: () => ({ newCDPSession: async () => cdp }), getByTestId: () => ({ textContent: () => new Promise(() => {}) }), screenshot: async () => Buffer.from('x') }"
    const run = drive(fakeApp('sleep 1\nexit 7'), `${cdp}; ${page}; return { contexts: () => [{ pages: () => [page] }], close: async () => {} }`, 30)
    expect(failure(run.events).error).toMatch(/runs\.exe exited with code 7/)
    expect(run.events.at(-1)).toEqual({ kind: 'done', ok: false })
    expect(run.ms).toBeLessThan(10_000)
  }, 60_000)
})

describe('the DevTools wait', () => {
  it('has its own limit while the app is still running', async () => {
    const app = startApp(fakeApp('exec sleep 30'), process.env, join(root, 'stderr.log'))
    try {
      await expect(connectUnlessExited(app, () => Promise.reject(new Error('connect ECONNREFUSED')), 300)).rejects.toThrow(
        'No webview after 0.3 s; runs.exe is still running (connect ECONNREFUSED)',
      )
    } finally {
      app.kill()
    }
  })

  it('returns what the first good attempt found', async () => {
    const app = startApp(fakeApp('exec sleep 30'), process.env, join(root, 'stderr.log'))
    let tries = 0
    try {
      await expect(connectUnlessExited(app, () => Promise.resolve(++tries < 3 ? null : 'page'), 5_000)).resolves.toBe('page')
    } finally {
      app.kill()
    }
  })
})
