// Runs under Windows Node (which strips TypeScript types itself), started by host.ts.
// Launches runs.exe with a scratch profile and a WebView2 DevTools port, attaches
// Playwright over CDP, runs one check, and prints one JSON event per line.
//
// Usage: node driver.ts <job.json>

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join } from 'node:path'

import type { Browser, CDPSession, Page } from 'playwright-core'

import { isCheck } from './check-api.ts'
import type { CheckContext } from './check-api.ts'
import type { DriverEvent, FrameEntry, FrameManifest, Job } from './events.ts'
import { launchEnv } from './launch-env.ts'
import { prepareProfile } from './profile.ts'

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

function killTree(pid: number): void {
  spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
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
  let app: ReturnType<typeof spawn> | null = null
  let browser: Browser | null = null
  let recorder: Recorder | null = null
  let page: Page | null = null
  let launchedAt = 0

  async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now()
    try {
      const value = await fn()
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
    await step('launch runs.exe', async () => {
      const env = launchEnv(process.env, {
        profile: job.profile,
        port,
        barePath: job.barePath === true,
        browserArgs: check.browserArgs?.(job.profile) ?? [],
      })
      if (job.barePath === true) emit({ kind: 'info', name: 'PATH given to the app', value: env['PATH'] ?? '' })
      launchedAt = Date.now()
      const child = spawn(job.exe, [], { env, stdio: 'ignore', windowsHide: false })
      app = child
      const exited = new Promise<never>((_, reject) => {
        child.once('error', reject)
        child.once('exit', (code) => {
          reject(new Error(`runs.exe exited with code ${String(code)} before the check finished`))
        })
      })
      exited.catch(() => undefined)
      if (child.pid === undefined) await sleep(200)
      if (child.pid === undefined) throw new Error(`Could not start ${job.exe}`)
      emit({ kind: 'launch', pid: child.pid, port })
    })
    const pid = (app as ReturnType<typeof spawn> | null)?.pid ?? 0

    await step('connect over DevTools', async () => {
      const deadline = Date.now() + timeoutMs
      let lastError = 'no attempt made'
      while (Date.now() < deadline) {
        try {
          browser = await chromium.connectOverCDP(`http://127.0.0.1:${String(port)}`, { timeout: 2000 })
          const found = browser.contexts().flatMap((c) => c.pages())[0]
          if (found !== undefined) {
            page = found
            return
          }
          await browser.close().catch(() => undefined)
          browser = null
          lastError = 'connected, but the webview has no page yet'
        } catch (err) {
          lastError = message(err)
        }
        await sleep(150)
      }
      throw new Error(`No webview on port ${String(port)} after ${String(job.timeoutSeconds)}s (${lastError})`)
    })
    if (page === null) throw new Error('unreachable: no page')
    const livePage: Page = page
    livePage.setDefaultTimeout(timeoutMs)

    if (job.recordSeconds !== null) {
      const started = new Recorder(livePage, join(job.outDir, 'frames'))
      await step('start recording', () => started.start())
      recorder = started
    }

    const context: CheckContext = {
      page: livePage,
      profile: job.profile,
      outDir: job.outDir,
      barePath: job.barePath === true,
      pid,
      timeoutSeconds: job.timeoutSeconds,
      args,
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
    emit({ kind: 'done', ok: true })
    return 0
  } catch (err) {
    if (failedStep === null) {
      emit({ kind: 'step', name: 'driver', ok: false, ms: 0, error: message(err) })
    }
    if (page !== null) {
      await (page as Page).screenshot({ type: 'png' }).then(
        (data) => {
          writeFileSync(join(job.outDir, 'failure.png'), data)
          emit({ kind: 'screenshot', file: 'failure.png', bytes: data.length })
        },
        () => undefined,
      )
    }
    emit({ kind: 'done', ok: false })
    return 1
  } finally {
    await (browser as Browser | null)?.close().catch(() => undefined)
    const child = app as ReturnType<typeof spawn> | null
    if (child?.pid !== undefined) killTree(child.pid)
    if (!job.keepProfile) rmSync(job.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  }
}

process.exitCode = await main().catch((err: unknown) => {
  emit({ kind: 'step', name: 'driver', ok: false, ms: 0, error: message(err) })
  emit({ kind: 'done', ok: false })
  return 1
})
