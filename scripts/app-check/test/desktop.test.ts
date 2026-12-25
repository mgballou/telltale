import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { USAGE } from '../args.ts'
import { main } from '../host.ts'
import { enterDesktopSession, interopSockets, retryInterop } from '../session.ts'
import type { Attempt, DesktopDeps, SessionAnswer } from '../session.ts'

/** `99_interop` goes away after the folder is read and before it is looked at. */
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    lstatSync: (path: string) => {
      if (path.endsWith('99_interop')) fs.rmSync(path)
      return fs.lstatSync(path)
    },
  }
})

/** A Windows that answers by socket; `''` is the shell's own `WSL_INTEROP`. */
function fakeWindows(answers: Record<string, SessionAnswer>, freeKb: number | null = 1_048_576) {
  const deps: DesktopDeps = {
    ask: (socket) => Promise.resolve(answers[socket ?? ''] ?? { session: null, why: 'no answer' }),
    sockets: () => Object.keys(answers).filter((s) => s !== ''),
    freeKb: () => Promise.resolve(freeKb),
  }
  return { deps }
}

describe('the desktop session', () => {
  it('moves a shell in session 0 to the first socket that reaches the desktop', async () => {
    const { deps } = fakeWindows({ '': { session: 0 }, '/w/2_interop': { session: 0 }, '/w/9_interop': { session: 1 } })
    const env: NodeJS.ProcessEnv = {}
    const desktop = await enterDesktopSession(deps, env)
    expect(desktop).toEqual({ ok: true, session: 1, note: 'this shell reaches Windows session 0; using /w/9_interop (session 1)' })
    expect(env['WSL_INTEROP']).toBe('/w/9_interop')
  })

  it('leaves a shell that is on the desktop as it is', async () => {
    const { deps } = fakeWindows({ '': { session: 1 }, '/w/2_interop': { session: 1 } })
    const env: NodeJS.ProcessEnv = { WSL_INTEROP: '/w/own' }
    expect(await enterDesktopSession(deps, env)).toEqual({ ok: true, session: 1, note: null })
    expect(env['WSL_INTEROP']).toBe('/w/own')
  })

  it('does not take an unanswered question for a pass', async () => {
    const { deps } = fakeWindows({ '': { session: null, why: 'timed out' }, '/w/9_interop': { session: 2 } })
    const env: NodeJS.ProcessEnv = {}
    expect(await enterDesktopSession(deps, env)).toMatchObject({ ok: true })
    expect(env['WSL_INTEROP']).toBe('/w/9_interop')
  })

  it('says what each socket answered and how much memory Windows has free when none reaches the desktop', async () => {
    const { deps } = fakeWindows({ '': { session: 0 }, '/w/2_interop': { session: 0 }, '/w/7_interop': { session: null, why: 'timed out' } })
    const env: NodeJS.ProcessEnv = {}
    const desktop = await enterDesktopSession(deps, env)
    if (desktop.ok) throw new Error('expected a failure')
    expect(desktop.error).toContain('this shell reaches Windows session 0, which has no desktop')
    expect(desktop.error).toContain('2_interop: session 0')
    expect(desktop.error).toContain('7_interop: timed out')
    expect(desktop.error).toContain('1.0 GB of memory free')
    expect(env['WSL_INTEROP']).toBeUndefined()
  })

  it('does not wait for a socket that hangs once another reaches the desktop, and stops asking it', async () => {
    const { deps } = fakeWindows({ '': { session: 0 } })
    let stopped = false
    const hanging: DesktopDeps = {
      ...deps,
      sockets: () => ['/w/2_interop', '/w/9_interop'],
      ask: (socket, signal) => {
        if (socket === null) return Promise.resolve({ session: 0 })
        if (socket === '/w/9_interop') return Promise.resolve({ session: 1 })
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            stopped = true
            resolve({ session: null, why: 'stopped' })
          })
        })
      },
    }
    expect(await enterDesktopSession(hanging, {})).toMatchObject({ ok: true, session: 1 })
    expect(stopped).toBe(true)
  })

  it('does not wait for its own probe to hang once another socket reaches the desktop, and stops it', async () => {
    let stopped = false
    const deps: DesktopDeps = {
      ...fakeWindows({}).deps,
      sockets: () => ['/w/9_interop'],
      ask: (socket, signal) => {
        if (socket !== null) return Promise.resolve({ session: 1 })
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            stopped = true
            resolve({ session: null, why: 'stopped' })
          })
        })
      },
    }
    const env: NodeJS.ProcessEnv = {}
    const desktop = await enterDesktopSession(deps, env)
    expect(desktop).toMatchObject({ ok: true, session: 1, note: expect.stringContaining('no answer yet') as string })
    expect(env['WSL_INTEROP']).toBe('/w/9_interop')
    expect(stopped).toBe(true)
  })

  it('keeps its own desktop when another socket only answers sooner', async () => {
    const deps: DesktopDeps = {
      ...fakeWindows({}).deps,
      sockets: () => ['/w/9_interop'],
      ask: (socket) => new Promise((resolve) => setTimeout(() => { resolve({ session: 1 }) }, socket === null ? 200 : 0)),
    }
    const env: NodeJS.ProcessEnv = {}
    expect(await enterDesktopSession(deps, env)).toEqual({ ok: true, session: 1, note: null })
    expect(env['WSL_INTEROP']).toBeUndefined()
  })

  it('waits for its own answer when no other socket reaches the desktop', async () => {
    const deps: DesktopDeps = {
      ...fakeWindows({}).deps,
      sockets: () => ['/w/9_interop'],
      ask: (socket) => new Promise((resolve) => setTimeout(() => { resolve({ session: socket === null ? 1 : 0 }) }, socket === null ? 200 : 0)),
    }
    expect(await enterDesktopSession(deps, {})).toEqual({ ok: true, session: 1, note: null })
  })

  it('tells the user to sign in only when every socket answered that it has no desktop', async () => {
    const all = await enterDesktopSession(fakeWindows({ '': { session: 0 }, '/w/2_interop': { session: 0 } }).deps, {})
    const some = await enterDesktopSession(fakeWindows({ '': { session: 0 }, '/w/2_interop': { session: null, why: 'UtilAcceptVsock' } }).deps, {})
    if (all.ok || some.ok) throw new Error('expected two failures')
    expect(all.error).toContain('Sign in to Windows')
    expect(some.error).not.toContain('Sign in to Windows')
    expect(some.error).toContain('a desktop may still be open. Run the check again.')
  })

  it('tries again when WSL fails to start PowerShell, and keeps that reason if the last try is cut off', async () => {
    const replies: Attempt[] = [
      { text: '', error: 'UtilAcceptVsock:281: accept4 failed 110', timedOut: false },
      { text: '', error: 'killed', timedOut: true },
    ]
    let tries = 0
    const reply = await retryInterop(() => Promise.resolve(replies[tries++] ?? { text: '1', error: null, timedOut: false }), 20_000)
    expect(reply.error).toBe('UtilAcceptVsock:281: accept4 failed 110')
    expect(tries).toBe(2)
  })

  it('says how long it waited for a PowerShell that never answers', async () => {
    const reply = await retryInterop(() => Promise.resolve({ text: '', error: 'killed', timedOut: true }), 20_000)
    expect(reply.error).toBe('no answer in 20 s')
  })

  it('says so when Windows will not report its free memory', async () => {
    const { deps } = fakeWindows({ '': { session: 0 } }, null)
    const desktop = await enterDesktopSession(deps, {})
    if (desktop.ok) throw new Error('expected a failure')
    expect(desktop.error).toContain('free memory unknown')
  })

  it('lists interop sockets and skips the links to them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-interop-'))
    try {
      writeFileSync(join(dir, '9_interop'), '')
      writeFileSync(join(dir, '2_interop'), '')
      writeFileSync(join(dir, 'other'), '')
      symlinkSync(join(dir, '2_interop'), join(dir, '1_interop'))
      expect(interopSockets(dir)).toEqual([join(dir, '2_interop'), join(dir, '9_interop')])
      expect(interopSockets(join(dir, 'missing'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a socket that goes away while the folder is read', () => {
  it('is left out, and the others are kept', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-interop-'))
    try {
      writeFileSync(join(dir, '9_interop'), '')
      writeFileSync(join(dir, '99_interop'), '')
      expect(interopSockets(dir)).toEqual([join(dir, '9_interop')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('--help', () => {
  it('says that --timeout does not change the wait for the webview', () => {
    expect(USAGE).toMatch(/--timeout <seconds>[^-]*webview always gets 30 s/)
  })
})

describe('app-check with no desktop to reach', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hands the desktop socket it found to every Windows program that follows', async () => {
    const out = mkdtempSync(join(tmpdir(), 'runs-desktop-'))
    const before = process.env['WSL_INTEROP']
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const { deps } = fakeWindows({ '': { session: 0 }, '/w/9_interop': { session: 1 } })
      expect(await main(['smoke', '--out', out, '--exe', join(out, 'missing-runs.exe')], deps)).toBe(1)
      expect(process.env['WSL_INTEROP']).toBe('/w/9_interop')
      expect(errors.mock.calls.join('\n')).toMatch(/^FAILED at step "find app"/)
    } finally {
      if (before === undefined) delete process.env['WSL_INTEROP']
      else process.env['WSL_INTEROP'] = before
      rmSync(out, { recursive: true, force: true })
    }
  })

  it('fails at its own step before it looks for the app', async () => {
    const out = mkdtempSync(join(tmpdir(), 'runs-nodesktop-'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const { deps } = fakeWindows({ '': { session: 0 } })
      expect(await main(['smoke', '--out', out, '--exe', join(out, 'missing-runs.exe')], deps)).toBe(1)
      expect(errors.mock.calls.join('\n')).toMatch(/^FAILED at step "desktop session": .*1\.0 GB of memory free/)
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  })
})
