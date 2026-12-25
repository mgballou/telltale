// Runs under Windows Node: starts runs.exe and waits for its webview, giving up as soon
// as the app is gone.

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'

export interface App {
  /** Undefined when the app could not start. */
  readonly pid: number | undefined
  /** Rejects when the app exits or cannot start. It never resolves. */
  readonly exited: Promise<never>
  running(): boolean
  /** Stop the app and its children. Does nothing once it has exited. */
  kill(): void
}

export function startApp(exe: string, env: NodeJS.ProcessEnv, stderrPath: string): App {
  // A file, not a pipe: a WebView child that outlives the app cannot keep the driver open.
  const stderr = openSync(stderrPath, 'w')
  const child = (() => {
    try {
      return spawn(exe, [], { env, stdio: ['ignore', 'ignore', stderr], windowsHide: false })
    } finally {
      closeSync(stderr)
    }
  })()
  const exited = new Promise<never>((_, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      const how = code === null ? `signal ${String(signal)}` : `code ${String(code)}`
      reject(new Error(`runs.exe exited with ${how} before the check finished`))
    })
  })
  exited.catch(() => undefined)
  const running = (): boolean => child.pid !== undefined && child.exitCode === null && child.signalCode === null
  return {
    pid: child.pid,
    exited,
    running,
    kill: () => {
      // Once the app has exited, Windows may give its pid to another program.
      if (!running()) return
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      else child.kill('SIGKILL')
    },
  }
}

function firstLine(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  // eslint-disable-next-line no-control-regex
  return (text.replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0] ?? text).trim()
}

/** Call `attempt` until it returns a value, the app exits, or `limitMs` passes. */
export async function connectUnlessExited<T>(app: App, attempt: () => Promise<T | null>, limitMs: number): Promise<T> {
  const deadline = Date.now() + limitMs
  let lastError = 'no attempt made'
  let over = false
  const poll = async (): Promise<T> => {
    while (!over && Date.now() < deadline) {
      try {
        const found = await attempt()
        if (found !== null) return found
        lastError = 'connected, but the webview has no page yet'
      } catch (err) {
        lastError = firstLine(err)
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw new Error(`No webview after ${String(limitMs / 1000)} s`)
  }
  try {
    return await Promise.race([poll(), app.exited])
  } catch (err) {
    if (app.running()) throw new Error(`${firstLine(err)}; runs.exe is still running (${lastError})`, { cause: err })
    // The exit and the limit can land together; the exit is the reason.
    const reason = await app.exited.catch((exit: unknown) => firstLine(exit))
    throw new Error(`${reason} (last connect error: ${lastError})`, { cause: err })
  } finally {
    over = true
  }
}

/** The last `count` lines the app wrote; none when the file cannot be read. */
export function lastLines(path: string, count: number): string[] {
  try {
    return readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .slice(-count)
  } catch {
    return []
  }
}
