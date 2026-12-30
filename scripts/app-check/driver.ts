// Runs under Windows Node (which strips TypeScript types itself), started by host.ts.
// Launches runs.exe with a scratch profile and a WebView2 DevTools port, attaches
// Playwright over CDP, runs one check, and prints one JSON event per line.
//
// Usage: node driver.ts <job.json>

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { freemem } from 'node:os'
import { join } from 'node:path'

import type { Browser, CDPSession, Page } from 'playwright-core'

import { isCheck } from './check-api.ts'
import type { CheckContext } from './check-api.ts'
import type { DriverEvent, FrameEntry, FrameManifest, Job } from './events.ts'
import { launchEnv } from './launch-env.ts'
import { connectUnlessExited, lastLines, startApp } from './launch.ts'
import type { App } from './launch.ts'
import { prepareProfile } from './profile.ts'

/** Longest to wait for a webview, whatever `--timeout` says. A good start takes about 2 s. */
const CONNECT_LIMIT_MS = 30_000
/** How long to wait for the app's exit code once its window has stopped answering. */
const EXIT_GRACE_MS = 3_000

function emit(event: DriverEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** First line of an error, without Playwright's ANSI-colored call log. */
function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  // eslint-disable-next-line no-control-regex
  return (text.replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0] ?? text).trim()
}

function isJob(value: unknown): value is Job {
  return (
    typeof value === 'object' &&
    value !== null &&
    'check' in value &&
    typeof value.check === 'string' &&
    'exe' in value &&
    typeof value.exe === 'string' &&
    'outDir' in value &&
    typeof value.outDir === 'string' &&
    'profile' in value &&
    typeof value.profile === 'string' &&
    'playwrightDir' in value &&
    typeof value.playwrightDir === 'string'
  )
}

type Chromium = { connectOverCDP(url: string, options?: { timeout?: number }): Promise<Browser> }

function loadChromium(playwrightDir: string): Chromium {
  const require = createRequire(join(playwrightDir, 'package.json'))
  const mod: unknown = require('playwright-core')
  if (typeof mod === 'object' && mod !== null && 'chromium' in mod) {
    const chromium: unknown = mod.chromium
    if (typeof chromium === 'object' && chromium !== null && 'connectOverCDP' in chromium) {
      return mod.chromium as Chromium
    }
  }
  throw new Error(`playwright-core in ${playwrightDir} has no chromium.connectOverCDP`)
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        resolve(port)
      })
    })
  })
}

function windowTitleOf(pid: number): string {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-Process -Id ${String(pid)} -ErrorAction SilentlyContinue).MainWindowTitle`,
    ],
    { encoding: 'utf8' },
  )
  return result.stdout.trim()
}

class Recorder {
  private readonly frames: FrameEntry[] = []
  private startedAt = Date.now()
  private pending = Promise.resolve()
  private sequence = 0
  private cdp: CDPSession | null = null

  private readonly page: Page
  private readonly dir: string

  constructor(page: Page, dir: string) {
    this.page = page
    this.dir = dir
    mkdirSync(this.dir, { recursive: true })
  }

  private save(data: Buffer): void {
    this.sequence += 1
    const file = `${String(this.sequence).padStart(6, '0')}.jpg`
    writeFileSync(join(this.dir, file), data)
    this.frames.push({ file, tMs: Date.now() - this.startedAt })
  }

  async start(): Promise<void> {
    this.cdp = await this.page.context().newCDPSession(this.page)
    const cdp = this.cdp
    cdp.on('Page.screencastFrame', (frame) => {
      this.pending = this.pending.then(async () => {
        this.save(Buffer.from(frame.data, 'base64'))
        await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId })
      })
      // The ack fails when the window has gone. `finish` still sees that; do not crash first.
      this.pending.catch(() => undefined)
    })
    // The screencast sends frames only when the window changes, so seed one.
    const seed = await this.page.screenshot({ type: 'jpeg', quality: 90 })
    this.startedAt = Date.now()
    this.save(seed)
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 })
  }

  /** Keep recording until `seconds` have passed since start, then write the manifest. */
  async finish(seconds: number): Promise<FrameManifest> {
    const remaining = seconds * 1000 - (Date.now() - this.startedAt)
    if (remaining > 0) await sleep(remaining)
    if (this.cdp !== null) {
      await this.cdp.send('Page.stopScreencast').catch(() => undefined)
      await this.pending
    }
    const endMs = Math.max(Date.now() - this.startedAt, seconds * 1000)
    // Close with a real frame so the last stretch shows the final state.
    const last = await this.page.screenshot({ type: 'jpeg', quality: 90 }).catch(() => null)
    if (last !== null) this.save(last)
    const frames = this.frames.filter((f) => f.tMs <= endMs)
    const manifest: FrameManifest = { frames, endMs }
    writeFileSync(join(this.dir, 'manifest.json'), JSON.stringify(manifest))
    return manifest
  }
}

async function main(): Promise<number> {
  const jobPath = process.argv[2]
  if (jobPath === undefined) throw new Error('Usage: node driver.ts <job.json>')
  const parsed: unknown = JSON.parse(readFileSync(jobPath, 'utf8'))
  if (!isJob(parsed)) throw new Error(`${jobPath} is not a job file`)
  const job = parsed

  const timeoutMs = job.timeoutSeconds * 1000
  const checkModule: unknown = await import(new URL(`./checks/${job.check}.ts`, import.meta.url).href)
  const checkExport = typeof checkModule === 'object' && checkModule !== null && 'default' in checkModule ? checkModule.default : null
  if (!isCheck(checkExport)) throw new Error(`checks/${job.check}.ts does not default-export defineCheck(...)`)
  const check = checkExport
  const args = job.checkArgs ?? []
  const refused = args.filter((arg) => !(check.flags ?? []).includes(arg))
  if (refused.length > 0) {
    const takes = (check.flags ?? []).join(', ') || 'none'
    emit({ kind: 'step', name: 'check options', ok: false, ms: 0, error: `${job.check} does not take ${refused.join(', ')} (it takes: ${takes})` })
    emit({ kind: 'done', ok: false })
    return 1
  }

  try {
    prepareProfile(job.profile, (profile) => check.prepare?.(profile, args))
  } catch (err) {
    emit({ kind: 'step', name: 'prepare the profile', ok: false, ms: 0, error: message(err) })
    emit({ kind: 'done', ok: false })
    return 1
  }
  const chromium = loadChromium(job.playwrightDir)
  mkdirSync(job.outDir, { recursive: true })

  const port = await freePort()
  let failedStep: string | null = null
  const stderrPath = join(job.outDir, 'app-stderr.log')
  let app: App | null = null
  let currentStep: string | null = null
  let browser: Browser | null = null
  let recorder: Recorder | null = null
  let page: Page | null = null
  let launchedAt = 0

  async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now()
    currentStep = name
    try {
      const value = await fn()
      currentStep = null
      emit({ kind: 'step', name, ok: true, ms: Date.now() - t0 })
      return value
    } catch (err) {
      failedStep = name
      emit({ kind: 'step', name, ok: false, ms: Date.now() - t0, error: message(err) })
      throw err
    }
  }

  async function shoot(name: string): Promise<string> {
    if (page === null) throw new Error('No page to screenshot')
    const file = `${name}.png`
    const data = await page.screenshot({ type: 'png' })
    writeFileSync(join(job.outDir, file), data)
    emit({ kind: 'screenshot', file, bytes: data.length })
    return file
  }

  try {
    const started = await step('launch runs.exe', async () => {
      const env = launchEnv(process.env, {
        profile: job.profile,
        port,
        barePath: job.barePath === true,
        browserArgs: check.browserArgs?.(job.profile) ?? [],
      })
      if (job.barePath === true) emit({ kind: 'info', name: 'PATH given to the app', value: env['PATH'] ?? '' })
      launchedAt = Date.now()
      const launched = startApp(job.exe, env, stderrPath)
      app = launched
      // A program that cannot start has no pid; `exited` then says why.
      if (launched.pid === undefined) await launched.exited
      emit({ kind: 'launch', pid: launched.pid ?? 0, port })
      return launched
    })
    const pid = started.pid ?? 0

    await step('connect over DevTools', async () => {
      const attempt = async (): Promise<Page | null> => {
        const opened = await chromium.connectOverCDP(`http://127.0.0.1:${String(port)}`, { timeout: 2000 })
        const found = opened.contexts().flatMap((c) => c.pages())[0]
        if (found === undefined) {
          await opened.close().catch(() => undefined)
          return null
        }
        browser = opened
        return found
      }
      try {
        page = await connectUnlessExited(started, attempt, CONNECT_LIMIT_MS)
      } catch (err) {
        const free = (freemem() / 1024 ** 3).toFixed(1)
        throw new Error(`${message(err)}; port ${String(port)}; Windows session ${String(job.session ?? 'unknown')}; Windows free memory ${free} GB`, { cause: err })
      }
    })
    if (page === null) throw new Error('unreachable: no page')
    const livePage: Page = page
    livePage.setDefaultTimeout(timeoutMs)

    const play = async (): Promise<void> => {
      if (job.recordSeconds !== null) {
        const next = new Recorder(livePage, join(job.outDir, 'frames'))
        await step('start recording', () => next.start())
        recorder = next
      }

      const context: CheckContext = {
        page: livePage,
        profile: job.profile,
        outDir: job.outDir,
        barePath: job.barePath === true,
        pid,
        timeoutSeconds: job.timeoutSeconds,
        args,
        serverUrl: job.serverUrl ?? null,
        step,
        screenshot: shoot,
        timing: (name, ms) => {
          emit({ kind: 'timing', name, ms })
        },
        info: (name, value) => {
          emit({ kind: 'info', name, value })
        },
        msFromLaunchToMark: async (markName) => {
          const origin = await livePage.evaluate(() => performance.timeOrigin)
          const start = await livePage.evaluate(
            (name) => performance.getEntriesByName(name)[0]?.startTime ?? null,
            markName,
          )
          return start === null ? null : Math.round(origin + start - launchedAt)
        },
        windowTitle: () => windowTitleOf(pid),
      }

      await check.run(context)

      if (recorder !== null && job.recordSeconds !== null) {
        const active = recorder
        const manifest = await step('finish recording', () => active.finish(job.recordSeconds ?? 0))
        emit({ kind: 'frames', manifest: 'frames/manifest.json', count: manifest.frames.length })
      }
    }
    // Every wait from here on ends when the app does.
    await Promise.race([play(), started.exited])
    emit({ kind: 'done', ok: true })
    return 0
  } catch (err) {
    if (failedStep === null) {
      emit({ kind: 'step', name: currentStep ?? 'driver', ok: false, ms: 0, error: message(err) })
    }
    const failed = app as App | null
    if (page !== null && failed?.running() === true) {
      try {
        const data = await Promise.race([(page as Page).screenshot({ type: 'png' }), failed.exited])
        writeFileSync(join(job.outDir, 'failure.png'), data)
        emit({ kind: 'screenshot', file: 'failure.png', bytes: data.length })
      } catch {
        // The window has gone, which a step can meet before the app's exit is heard of.
        await Promise.race([failed.exited, sleep(EXIT_GRACE_MS)]).catch(() => undefined)
      }
    }
    if (failed !== null && !failed.running()) {
      await failed.exited.catch((exit: unknown) => {
        emit({ kind: 'info', name: 'app', value: message(exit) })
      })
    }
    for (const line of lastLines(stderrPath, 20)) emit({ kind: 'info', name: 'app stderr', value: line })
    emit({ kind: 'done', ok: false })
    return 1
  } finally {
    await (browser as Browser | null)?.close().catch(() => undefined)
    ;(app as App | null)?.kill()
    if (!job.keepProfile) rmSync(job.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  }
}

const code = await main().catch((err: unknown) => {
  emit({ kind: 'step', name: 'driver', ok: false, ms: 0, error: message(err) })
  emit({ kind: 'done', ok: false })
  return 1
})
// A check cut off by the app's exit may still hold timers; do not wait for them.
process.stdout.write('', () => process.exit(code))
