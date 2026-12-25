// Which Windows session this shell's WSL interop socket reaches. A shell with no desktop
// terminal behind it (a service, a boot task) reaches session 0, where runs.exe cannot
// make a window, so there would be no webview to attach to.

import { execFile } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const INTEROP_DIR = '/run/WSL'
// A Windows program that WSL fails to start says so only after about 10 s. These leave room
// to try again and still answer within a minute.
const SESSION_MS = 35_000
const MEMORY_MS = 15_000
const ATTEMPTS = 3
/** How much longer this shell's own socket gets to answer once another has reached the desktop. */
const OWN_GRACE_MS = 2_000

export type SessionAnswer =
  | { readonly session: number }
  | { readonly session: null; readonly why: string }

export interface DesktopDeps {
  /** The session a Windows program lands in through `socket`, or through this shell's own. */
  readonly ask: (socket: string | null, signal: AbortSignal) => Promise<SessionAnswer>
  readonly sockets: () => readonly string[]
  /** Windows free physical memory, or null when Windows does not say. */
  readonly freeKb: () => Promise<number | null>
}

export type Desktop =
  | { readonly ok: true; readonly session: number; readonly note: string | null }
  | { readonly ok: false; readonly error: string }

function describe(answer: SessionAnswer): string {
  return answer.session === null ? answer.why : `session ${String(answer.session)}`
}

/** The session number when it has a desktop, else null. Session 0 has none. */
function desktopOf(answer: SessionAnswer): number | null {
  return answer.session !== null && answer.session > 0 ? answer.session : null
}

/** Make `env` reach a desktop session, so every Windows program started with it gets one. */
export async function enterDesktopSession(deps: DesktopDeps, env: NodeJS.ProcessEnv): Promise<Desktop> {
  // All asked at once. This shell's own socket wins if it reaches the desktop; else the first
  // that does. A socket that hangs costs at most `OWN_GRACE_MS` once another reaches the desktop.
  const stop = new AbortController()
  const ownAnswer = deps.ask(null, stop.signal)
  const others = deps.sockets().map((socket) => ({ socket, answer: deps.ask(socket, stop.signal) }))
  const firstOther = Promise.any(
    others.map(async ({ socket, answer }) => {
      const session = desktopOf(await answer)
      if (session === null) throw new Error(`${socket} has no desktop`)
      return { socket, session }
    }),
  ).catch(() => null)
  const unanswered: SessionAnswer = { session: null, why: 'no answer yet' }
  try {
    const own = await Promise.race([
      ownAnswer,
      firstOther.then((found) => (found === null ? ownAnswer : sleep(OWN_GRACE_MS, unanswered, { signal: stop.signal }))),
    ])
    const ownDesktop = desktopOf(own)
    if (ownDesktop !== null) return { ok: true, session: ownDesktop, note: null }
    const here = own.session === null
      ? `Windows did not say which session this shell reaches (${own.why})`
      : `this shell reaches Windows session ${String(own.session)}`

    const found = await firstOther
    if (found !== null) {
      env['WSL_INTEROP'] = found.socket
      return { ok: true, session: found.session, note: `${here}; using ${found.socket} (session ${String(found.session)})` }
    }

    const tried = await Promise.all(others.map(async ({ socket, answer }) => ({ socket, answer: await answer })))
    const freeKb = await deps.freeKb()
    const memory = freeKb === null ? 'Windows free memory unknown' : `Windows has ${(freeKb / 1024 ** 2).toFixed(1)} GB of memory free`
    const sockets = tried.map((t) => `${basename(t.socket)}: ${describe(t.answer)}`).join('; ') || 'none found'
    const answered = own.session !== null && tried.every((t) => t.answer.session !== null)
    const advice = answered
      ? 'Sign in to Windows, leave a WSL terminal open on the desktop, and run the check again.'
      : 'Not every socket answered, so a desktop may still be open. Run the check again.'
    return {
      ok: false,
      error:
        `${here}${own.session === 0 ? ', which has no desktop' : ''}, and no socket in ${INTEROP_DIR} reached a desktop (${sockets}). ` +
        `${memory}. ${advice}`,
    }
  } finally {
    stop.abort()
  }
}

/** The interop sockets themselves; `1_interop` and its like are links to one of them. */
export function interopSockets(dir: string = INTEROP_DIR): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('_interop'))
    .map((name) => join(dir, name))
    .filter((path) => {
      try {
        return !lstatSync(path).isSymbolicLink()
      } catch {
        // Its shell ended after the folder was read, and the socket went with it.
        return false
      }
    })
    .sort()
}

/** One try at running a PowerShell script. */
export interface Attempt {
  readonly text: string
  readonly error: string | null
  /** The time limit cut it off, so `error` says nothing about why. */
  readonly timedOut: boolean
}

function powershell(script: string, socket: string | null, timeoutMs: number, signal?: AbortSignal): Promise<Attempt> {
  const env = socket === null ? process.env : { ...process.env, WSL_INTEROP: socket }
  return new Promise((resolve) => {
    execFile(
      POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env, timeout: timeoutMs, killSignal: 'SIGKILL', signal },
      (err, stdout, stderr) => {
        const text = stdout.trim()
        if (err === null) resolve({ text, error: null, timedOut: false })
        else resolve({ text, error: stderr.trim().split('\n')[0] || err.message, timedOut: err.killed === true })
      },
    )
  })
}

/** Try again when WSL fails to start the program. All tries share one time limit. */
export async function retryInterop(run: (timeoutMs: number) => Promise<Attempt>, limitMs: number): Promise<Attempt> {
  const deadline = Date.now() + limitMs
  let failure: Attempt | null = null
  for (let tries = 1; ; tries++) {
    const reply = await run(Math.max(1_000, deadline - Date.now()))
    if (reply.timedOut) return failure ?? { ...reply, error: `no answer in ${String(Math.round(limitMs / 1000))} s` }
    if (reply.error === null || !reply.error.includes('UtilAcceptVsock')) return reply
    failure = reply
    if (tries >= ATTEMPTS || Date.now() >= deadline) return reply
  }
}

export const windowsDesktop: DesktopDeps = {
  async ask(socket, signal) {
    const reply = await retryInterop(
      (ms) => powershell('(Get-Process -Id $PID).SessionId', socket, ms, signal),
      SESSION_MS,
    )
    if (reply.error === null && /^\d+$/.test(reply.text)) return { session: Number(reply.text) }
    return { session: null, why: reply.error ?? 'blank answer' }
  },
  sockets: () => interopSockets(),
  async freeKb() {
    const reply = await retryInterop(
      (ms) => powershell('(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory', null, ms),
      MEMORY_MS,
    )
    return reply.error === null && /^\d+$/.test(reply.text) ? Number(reply.text) : null
  },
}
