// The WSL side of `scripts/app-check.mjs`: picks the build, takes the shared lock,
// starts the Windows-side driver, prints what it reports, and turns frames into an MP4.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { companionFor } from './companion.ts'
import type { Companion } from './companion.ts'
import { UsageError, USAGE, parseArgs } from './args.ts'
import type { Options } from './args.ts'
import { isFrameManifest, parseEvent } from './events.ts'
import type { DriverEvent, Job } from './events.ts'
import {
  defaultExe,
  defaultOutRoot,
  defaultPlaywrightDir,
  isInside,
  isWindowsPath,
  toWindowsPath,
  toWslPath,
  windowsUser,
} from './paths.ts'
import { encode } from './record.ts'
import { assertDisposableProfile } from './profile.ts'
import { enterDesktopSession, windowsDesktop } from './session.ts'
import type { DesktopDeps } from './session.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
/** The lock every agent on this PC shares for Windows builds and app checks (`apps/runs/scripts/win.py`). */
const LOCK_PATH = process.env['RUNS_BUILD_LOCK'] || join(homedir(), 'projects', '.worktrees', '.locks', 'browser.lock')
const NODE_EXE = '/mnt/c/Program Files/nodejs/node.exe'
const NPM_CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
const INTEROP_FAILURE = 'UtilAcceptVsock'
const INTEROP_ATTEMPTS = 4
const LOCK_BUSY = 200

export function listChecks(dir: string = join(HERE, 'checks')): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => basename(f, '.ts'))
    .sort()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function pinnedPlaywright(): string {
  const raw: unknown = JSON.parse(readFileSync(join(HERE, 'windows', 'package.json'), 'utf8'))
  if (typeof raw === 'object' && raw !== null && 'dependencies' in raw) {
    const deps = raw.dependencies
    if (typeof deps === 'object' && deps !== null && 'playwright-core' in deps && typeof deps['playwright-core'] === 'string') {
      return deps['playwright-core']
    }
  }
  throw new Error('windows/package.json does not pin playwright-core')
}

interface Finished {
  readonly code: number
  readonly stderr: string
  readonly sawEvent: boolean
}

/** Run a Windows program from WSL; call `onLine` for each stdout line. */
function runWindows(
  command: string,
  args: readonly string[],
  cwd: string,
  onLine: (line: string) => void,
  lock: 'none' | 'try' | 'wait',
  lockSeconds = 120,
): Promise<Finished> {
  return new Promise((resolveRun, rejectRun) => {
    const useLock = lock !== 'none' && existsSync(dirname(LOCK_PATH))
    const [cmd, cmdArgs] = useLock
      ? ['flock', ['-E', String(LOCK_BUSY), ...(lock === 'try' ? ['--nonblock'] : ['--timeout', String(lockSeconds)]), LOCK_PATH, command, ...args]]
      : [command, [...args]]
    const child = spawn(cmd, cmdArgs, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    let sawEvent = false
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderr += text
      process.stderr.write(text)
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line.trim().startsWith('{')) sawEvent = true
      onLine(line)
    })
    child.once('error', rejectRun)
    child.once('close', (code) => {
      if (useLock && lock === 'try' && code === LOCK_BUSY) {
        console.log(`Waiting up to ${String(lockSeconds)} s for the shared browser lock: ${LOCK_PATH}`)
        runWindows(command, args, cwd, onLine, 'wait', lockSeconds).then(resolveRun, rejectRun)
        return
      }
      resolveRun({ code: code ?? 1, stderr, sawEvent })
    })
  })
}

/** Start a Windows program, retrying when WSL fails to launch it before it runs. */
async function runWithRetry(
  command: string,
  args: readonly string[],
  cwd: string,
  onLine: (line: string) => void,
  lock: 'none' | 'try' | 'wait',
  lockSeconds = 120,
): Promise<Finished> {
  for (let attempt = 1; ; attempt++) {
    const result = await runWindows(command, args, cwd, onLine, lock, lockSeconds)
    const interop = result.stderr.includes(INTEROP_FAILURE) && !result.sawEvent
    if (result.code === 0 || !interop || attempt >= INTEROP_ATTEMPTS) return result
    console.log(`WSL interop failed to start ${basename(command)}; retrying (${String(attempt)}/${String(INTEROP_ATTEMPTS)})`)
    await sleep(2000 * attempt)
  }
}

async function ensurePlaywright(dir: string): Promise<void> {
  const pinned = pinnedPlaywright()
  const installed = toWslPath(join(dir, 'node_modules', 'playwright-core', 'package.json').replaceAll('/', '\\'))
  try {
    const raw: unknown = JSON.parse(readFileSync(installed, 'utf8'))
    if (typeof raw === 'object' && raw !== null && 'version' in raw && raw.version === pinned) return
  } catch {
    // Not installed yet.
  }
  console.log(`Installing playwright-core ${pinned} for Windows Node in ${dir}`)
  const wslDir = toWslPath(dir)
  mkdirSync(wslDir, { recursive: true })
  writeFileSync(join(wslDir, 'package.json'), readFileSync(join(HERE, 'windows', 'package.json')))
  const result = await runWithRetry(
    NODE_EXE,
    [NPM_CLI, 'install', '--no-audit', '--no-fund', '--no-progress'],
    wslDir,
    (line) => {
      console.log(line)
    },
    'none',
  )
  if (result.code !== 0) throw new Error(`npm install in ${dir} exited with code ${String(result.code)}`)
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

function print(event: DriverEvent, outWsl: string): void {
  switch (event.kind) {
    case 'launch':
      console.log(`  launched runs.exe (pid ${String(event.pid)}, DevTools port ${String(event.port)})`)
      break
    case 'step':
      console.log(
        event.ok
          ? `  ok    ${event.name} (${String(event.ms)} ms)`
          : `  FAIL  ${event.name} (${String(event.ms)} ms): ${event.error}`,
      )
      break
    case 'timing':
      console.log(`  time  ${event.name}: ${String(event.ms)} ms`)
      break
    case 'info':
      console.log(`  info  ${event.name}: ${event.value}`)
      break
    case 'screenshot':
      console.log(`  shot  ${join(outWsl, event.file)} (${String(event.bytes)} bytes)`)
      break
    default:
      break
  }
}

function killApp(pid: number): void {
  spawnSync('/mnt/c/Windows/System32/taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
}

function resolveExe(options: Options): string {
  if (options.exe === null) return defaultExe(options.release)
  return isWindowsPath(options.exe) ? options.exe : toWindowsPath(options.exe)
}

export async function main(argv: readonly string[], desktopDeps: DesktopDeps = windowsDesktop): Promise<number> {
  let options: Options
  try {
    options = parseArgs(argv)
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n\n${USAGE}`)
      return 2
    }
    throw err
  }
  const checks = listChecks()
  if (options.help || (options.check === null && !options.list)) {
    console.log(USAGE)
    console.log(`Checks: ${checks.join(', ')}`)
    return options.help ? 0 : 2
  }
  if (options.list) {
    for (const name of checks) console.log(name)
    return 0
  }
  const check = options.check ?? ''
  if (!checks.includes(check)) {
    console.error(`Unknown check "${check}". Checks: ${checks.join(', ')}`)
    return 2
  }

  const outRoot = resolve(options.out ?? process.env['APP_CHECK_OUT'] ?? defaultOutRoot())
  if (isInside(REPO_ROOT, outRoot)) {
    console.error(`Refusing to write into the repository: ${outRoot}. Pass --out <folder outside the repo>.`)
    return 2
  }
  // Before the build and the lock: with no desktop, nothing after this can work.
  const desktop = await enterDesktopSession(desktopDeps, process.env)
  if (!desktop.ok) {
    console.error(`FAILED at step "desktop session": ${desktop.error}`)
    return 1
  }
  if (desktop.note !== null) console.log(desktop.note)
  const outDir = join(outRoot, `${timestamp()}-${check}`)
  mkdirSync(outDir, { recursive: true })

  if (options.build) {
    console.log('Building the Windows app (apps/runs/scripts/win.py build) ...')
    const build = spawnSync('python3', [join(REPO_ROOT, 'apps', 'runs', 'scripts', 'win.py'), 'build', ...(options.release ? ['--release'] : [])], {
      stdio: 'inherit',
    })
    if (build.status !== 0) {
      console.error('FAILED at step "build": win.py build exited non-zero')
      return 1
    }
  }

  const exe = resolveExe(options)
  if (!existsSync(toWslPath(exe))) {
    console.error(`FAILED at step "find app": ${exe} does not exist. Run with --build, or: pnpm --filter runs build:win`)
    return 1
  }

  const playwrightDir = defaultPlaywrightDir()
  try {
    await ensurePlaywright(playwrightDir)
  } catch (err) {
    console.error(`FAILED at step "install playwright": ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  const user = windowsUser()
  const profile = options.profile === null
    ? `C:\\Users\\${user}\\AppData\\Local\\Temp\\runs-check-${check}-${String(process.pid)}`
    : toWindowsPath(options.profile)
  if (options.profile !== null) assertDisposableProfile(toWslPath(profile))
  const outWin = toWindowsPath(outDir)
  let companion: Companion | null
  try {
    companion = await companionFor(check, REPO_ROOT)
  } catch (err) {
    console.error(`FAILED at step "start the server": ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  const job: Job = {
    check,
    exe,
    barePath: options.barePath,
    profile,
    outDir: outWin,
    recordSeconds: options.recordSeconds,
    timeoutSeconds: options.timeoutSeconds,
    keepProfile: options.keepProfile,
    playwrightDir,
    checkArgs: options.checkArgs,
    session: desktop.session,
    serverUrl: companion?.url,
  }
  const jobFile = join(outDir, 'job.json')
  writeFileSync(jobFile, JSON.stringify(job, null, 2))

  const exeStat = statSync(toWslPath(exe))
  console.log(`check ${check}`)
  console.log(`  app      ${exe} (built ${exeStat.mtime.toISOString()})`)
  console.log(`  profile  ${profile}`)
  console.log(`  output   ${outDir}`)
  if (companion !== null) console.log(`  server   ${companion.url}`)

  let failedStep: { name: string; error: string } | null = null
  let appPid: number | null = null
  let done: boolean | null = null
  let framesManifest: string | null = null
  const t0 = Date.now()
  const onLine = (line: string): void => {
    const event = parseEvent(line)
    if (event === null) return
    print(event, outDir)
    if (event.kind === 'launch') {
      appPid = event.pid
      // The shared lock is taken after the line above prints, so another tree's build can land
      // in between. Stat the exe again now that the app has launched from it.
      const launched = statSync(toWslPath(exe)).mtime
      const changed = launched.getTime() !== exeStat.mtime.getTime()
      console.log(`  launched ${changed ? 'a REBUILT exe' : 'the exe'} (built ${launched.toISOString()})`)
    }
    if (event.kind === 'step' && !event.ok && failedStep === null) failedStep = { name: event.name, error: event.error }
    if (event.kind === 'frames') framesManifest = event.manifest
    if (event.kind === 'done') done = event.ok
  }

  const killTimer = setTimeout(
    () => {
      console.error('The driver did not finish in time; stopping the app.')
      if (appPid !== null) killApp(appPid)
    },
    (options.timeoutSeconds * 6 + (options.recordSeconds ?? 0) + 30) * 1000,
  )
  const onSignal = (): void => {
    if (appPid !== null) killApp(appPid)
    void companion?.stop()
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  let result: Finished
  try {
    result = await runWithRetry(
      NODE_EXE,
      [toWindowsPath(join(HERE, 'driver.ts')), toWindowsPath(jobFile)],
      toWslPath(playwrightDir),
      onLine,
      options.lock ? 'try' : 'none',
      options.lockSeconds,
    )
  } finally {
    clearTimeout(killTimer)
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    await companion?.stop()
  }
  // A driver that reported done has stopped the app itself, and Windows may reuse the pid.
  if (result.code !== 0 && (done as boolean | null) === null && appPid !== null) killApp(appPid)
  if (result.code === LOCK_BUSY && options.lock) {
    console.error(
      `FAILED at step "shared lock": ${LOCK_PATH} stayed held for ${String(options.lockSeconds)} s. Another agent is using the browser or a build. Try again, raise --lock-timeout, or pass --no-lock.`,
    )
    return 1
  }

  const failure = failedStep as { name: string; error: string } | null
  if (failure !== null || done !== true) {
    const name = failure?.name ?? 'driver'
    const error = failure?.error ?? `the driver exited with code ${String(result.code)} before it reported done`
    console.error(`FAILED at step "${name}": ${error}`)
    console.error(`  output folder: ${outDir}`)
    return 1
  }

  if (options.recordSeconds !== null) {
    try {
      const manifestPath = join(outDir, framesManifest ?? 'frames/manifest.json')
      const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isFrameManifest(manifest)) throw new Error(`${manifestPath} is not a frame manifest`)
      const video = join(outDir, `${check}.mp4`)
      const measured = await encode(join(outDir, 'frames'), manifest, video)
      rmSync(join(outDir, 'frames'), { recursive: true, force: true })
      console.log(`  video ${video}`)
      console.log(
        `        ffprobe: ${measured.seconds.toFixed(2)} s, ${String(measured.width)}x${String(measured.height)}, ${measured.codec}, ${String(measured.bytes)} bytes (${String(manifest.frames.length)} frames)`,
      )
    } catch (err) {
      console.error(`FAILED at step "record video": ${err instanceof Error ? err.message : String(err)}`)
      console.error(`  output folder: ${outDir}`)
      return 1
    }
  }

  console.log(`PASS ${check} in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  console.log(`  output folder: ${outDir}`)
  return 0
}
