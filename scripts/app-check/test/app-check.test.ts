import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { UsageError, parseArgs } from '../args.ts'
import { isFrameManifest, parseEvent } from '../events.ts'
import { listChecks } from '../host.ts'
import installed from '../checks/installed.ts'
import type { CheckContext } from '../check-api.ts'
import { launchEnv } from '../launch-env.ts'
import { outsideRequests } from '../netlog.ts'
import { defaultExe, isInside, isWindowsPath, toWindowsPath, toWslPath } from '../paths.ts'
import { concatList, evenSize, parseProbe } from '../record.ts'
import { assertDisposableProfile, prepareProfile } from '../profile.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

describe('parseArgs', () => {
  it('reads a check and its options', () => {
    const o = parseArgs(['smoke', '--record', '5', '--out=/tmp/x', '--profile=/mnt/d/check-profile', '--no-lock', '--timeout', '10'])
    expect(o.check).toBe('smoke')
    expect(o.recordSeconds).toBe(5)
    expect(o.out).toBe('/tmp/x')
    expect(o.profile).toBe('/mnt/d/check-profile')
    expect(o.lock).toBe(false)
    expect(o.timeoutSeconds).toBe(10)
  })

  it('defaults to the lock, 30 s waits and no recording', () => {
    const o = parseArgs(['smoke'])
    expect(o).toMatchObject({ lock: true, lockSeconds: 120, timeoutSeconds: 30, recordSeconds: null, build: false, profile: null })
  })

  it("passes options after the check name that it does not know to the check", () => {
    expect(parseArgs(['scan', '--cold', '--timeout', '60'])).toMatchObject({ check: 'scan', checkArgs: ['--cold'], timeoutSeconds: 60 })
    expect(parseArgs(['smoke']).checkArgs).toEqual([])
  })

  it('rejects bad input with a usage error', () => {
    expect(() => parseArgs(['smoke', '--record'])).toThrow(UsageError)
    expect(() => parseArgs(['smoke', '--record', '0'])).toThrow(UsageError)
    expect(() => parseArgs(['smoke', '--record', 'abc'])).toThrow(UsageError)
    expect(() => parseArgs(['--bogus', 'smoke'])).toThrow(UsageError)
    expect(() => parseArgs(['smoke', 'files'])).toThrow(UsageError)
  })
})

describe('an installed app', () => {
  const base = { Path: 'C:\\Program Files\\nodejs;C:\\tools\\cargo', SystemRoot: 'C:\\Windows', OTHER: 'kept' }

  it('takes --exe and --bare-path', () => {
    expect(parseArgs(['installed', '--exe', 'C:\\x\\runs.exe', '--bare-path'])).toMatchObject({ exe: 'C:\\x\\runs.exe', barePath: true })
    expect(parseArgs(['smoke']).barePath).toBe(false)
  })

  it('launches with Windows system folders as its whole PATH', () => {
    const env = launchEnv(base, { profile: 'C:\\p', port: 9, barePath: true, browserArgs: [] })
    const paths = Object.keys(env).filter((key) => key.toLowerCase() === 'path')
    expect(paths).toEqual(['PATH'])
    expect(env['PATH']).toBe('C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem')
    expect(env['OTHER']).toBe('kept')
  })

  it("keeps the caller's PATH otherwise, and passes the profile and browser switches", () => {
    const env = launchEnv(base, { profile: 'C:\\p', port: 9, barePath: false, browserArgs: ['--x=1'] })
    expect(env['Path']).toBe(base.Path)
    expect(env['RUNS_PROFILE']).toBe('C:\\p')
    expect(env['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']).toBe('--remote-debugging-port=9 --x=1')
  })

  it('quotes a switch value with a space in it, which would otherwise end at the space', () => {
    const env = launchEnv(base, { profile: 'C:\\a b', port: 9, barePath: false, browserArgs: ['--log-net-log=C:\\a b\\netlog.json', '--x=1'] })
    expect(env['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']).toBe('--remote-debugging-port=9 --log-net-log="C:\\a b\\netlog.json" --x=1')
  })

  it('names every address in a net log that is not the app itself, even in a log cut short', () => {
    const log = [
      '{"constants":{},"events": [',
      '{"params":{"url":"http://tauri.localhost/index.html"},"type":1},',
      '{"params":{"url":"http://ipc.localhost/profile_info"},"type":1},',
      '{"params":{"url":"http://127.0.0.1:9/json"},"type":1},',
      '{"params":{"url":"data:image/png;base64,AA"},"type":1},',
      '{"params":{"url":"https://example.com/a?b=1"},"type":1},',
      '{"params":{"original_url":"wss://example.org/s"},"type":1},',
      '{"params":{"url":"https://exa',
    ].join('\n')
    expect(outsideRequests(log)).toEqual(['https://example.com/a?b=1', 'wss://example.org/s'])
  })
})

describe('the installed check', () => {
  it('names a host the webview looked up, not only addresses it asked for', () => {
    const log = [
      '{"constants":{},"events": [',
      '{"params":{"host":"http://tauri.localhost"},"type":4},',
      '{"params":{"host":"wpad:80"},"type":4},',
      '{"params":{"host":"https://example.com:443"},"type":4},',
      '{"params":{"host":"wpad:80"},"type":4},',
    ].join('\n')
    expect(outsideRequests(log)).toEqual(['lookup of wpad', 'lookup of example.com'])
  })

  it('refuses to pass an app launched with the PATH of a developer', async () => {
    const context = { barePath: false, step: <T>(_name: string, fn: () => Promise<T>): Promise<T> => fn() }
    await expect(installed.run(context as unknown as CheckContext)).rejects.toThrow('--bare-path')
  })
})

describe('disposable app-check profiles', () => {
  it('accepts a missing or empty profile directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'runs-profile-'))
    try {
      const missing = join(root, 'missing')
      const empty = join(root, 'empty')
      mkdirSync(empty)
      expect(() => assertDisposableProfile(missing)).not.toThrow()
      expect(() => assertDisposableProfile(empty)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a nonempty profile and preserves its marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'runs-profile-'))
    try {
      const marker = join(root, 'keep.txt')
      writeFileSync(marker, 'existing data')
      const prepare = vi.fn()
      expect(() => prepareProfile(root, prepare)).toThrow(/not empty/)
      expect(prepare).not.toHaveBeenCalled()
      expect(readFileSync(marker, 'utf8')).toBe('existing data')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a nonempty profile through the driver entry point before launch and preserves its marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'runs-driver-profile-'))
    const profile = join(root, 'profile')
    const marker = join(profile, 'keep.txt')
    const jobPath = join(root, 'job.json')
    mkdirSync(profile)
    writeFileSync(marker, 'existing data')
    writeFileSync(jobPath, JSON.stringify({
      check: 'smoke',
      exe: join(root, 'missing-runs.exe'),
      profile,
      outDir: join(root, 'out'),
      recordSeconds: null,
      timeoutSeconds: 1,
      keepProfile: false,
      playwrightDir: join(root, 'missing-playwright'),
    }))
    try {
      const driver = join(HERE, '..', 'driver.ts')
      const child = spawnSync(process.execPath, ['--experimental-strip-types', driver, jobPath], { encoding: 'utf8', timeout: 15_000 })
      expect(child.status).toBe(1)
      const events = child.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; name?: string; error?: string })
      expect(events).toContainEqual(expect.objectContaining({ kind: 'step', name: 'prepare the profile', error: expect.stringMatching(/not empty/) }))
      expect(readFileSync(marker, 'utf8')).toBe('existing data')
      expect(child.stdout).not.toContain('launch runs.exe')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('paths', () => {
  it.each([[false, 'debug'], [true, 'release']])('launches the exe from the folder RUNS_CARGO_TARGET_DIR names (release: %s)', (release, profile) => {
    vi.stubEnv('RUNS_CARGO_TARGET_DIR', 'D:\\build\\mine')
    try {
      expect(defaultExe(release)).toBe(`D:\\build\\mine\\${profile}\\runs.exe`)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([undefined, ''])('launches the exe from the usual build folder when the variable is %j', (value) => {
    vi.stubEnv('RUNS_CARGO_TARGET_DIR', value)
    try {
      expect(defaultExe(false)).toMatch(/\\AppData\\Local\\run-explorer-build\\target\\debug\\runs\.exe$/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('maps WSL paths to Windows paths and back', () => {
    expect(toWindowsPath('/mnt/c/Users/a/b', 'Ubuntu')).toBe('C:\\Users\\a\\b')
    expect(toWindowsPath('/home/a/x y', 'Ubuntu')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\a\\x y')
    expect(toWslPath('C:\\Users\\a\\b', 'Ubuntu')).toBe('/mnt/c/Users/a/b')
    expect(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\a', 'Ubuntu')).toBe('/home/a')
    expect(toWindowsPath('C:\\x')).toBe('C:\\x')
  })

  it('tells Windows paths from WSL paths', () => {
    expect(isWindowsPath('C:\\a')).toBe(true)
    expect(isWindowsPath('\\\\wsl.localhost\\Ubuntu')).toBe(true)
    expect(isWindowsPath('/mnt/c/a')).toBe(false)
  })

  it('finds a path inside a folder, and not a sibling that shares a prefix', () => {
    expect(isInside('/a/repo', '/a/repo/out')).toBe(true)
    expect(isInside('/a/repo', '/a/repo')).toBe(true)
    expect(isInside('/a/repo', '/a/repo-out')).toBe(false)
  })
})

describe('driver events', () => {
  it('parses each event kind and ignores other lines', () => {
    expect(parseEvent('{"kind":"launch","pid":1,"port":2}')).toEqual({ kind: 'launch', pid: 1, port: 2 })
    expect(parseEvent('{"kind":"step","name":"a","ok":true,"ms":3}')).toMatchObject({ ok: true })
    expect(parseEvent('{"kind":"step","name":"a","ok":false,"ms":3,"error":"x"}')).toMatchObject({ ok: false, error: 'x' })
    expect(parseEvent('{"kind":"step","name":"a","ok":false,"ms":3}')).toBeNull()
    expect(parseEvent('{"kind":"done","ok":true}')).toEqual({ kind: 'done', ok: true })
    expect(parseEvent('warning: something')).toBeNull()
    expect(parseEvent('{not json')).toBeNull()
  })

  it('checks a frame manifest', () => {
    expect(isFrameManifest({ frames: [{ file: 'a.jpg', tMs: 0 }], endMs: 10 })).toBe(true)
    expect(isFrameManifest({ frames: [{ file: 'a.jpg' }], endMs: 10 })).toBe(false)
  })
})

describe('recording', () => {
  it('gives each frame the time until the next, and the last until the end', () => {
    const list = concatList({
      frames: [
        { file: '000001.jpg', tMs: 0 },
        { file: '000002.jpg', tMs: 1500 },
      ],
      endMs: 5000,
    })
    expect(list).toBe(
      [
        'ffconcat version 1.0',
        "file '000001.jpg'",
        'duration 1.500',
        "file '000002.jpg'",
        'duration 3.500',
        "file '000002.jpg'",
        '',
      ].join('\n'),
    )
  })

  it('rounds sizes down to even numbers for h264', () => {
    expect(evenSize(1281, 821)).toEqual({ width: 1280, height: 820 })
  })

  it('reads ffprobe output, and says when it has no video', () => {
    const json = JSON.stringify({ streams: [{ codec_name: 'h264', width: 4, height: 2 }], format: { duration: '5.03' } })
    expect(parseProbe(json)).toEqual({ seconds: 5.03, width: 4, height: 2, codec: 'h264' })
    expect(() => parseProbe('{"streams":[],"format":{}}')).toThrow('no video stream')
  })
})

describe('checks', () => {
  it('lists smoke, and every check file default-exports defineCheck', () => {
    const names = listChecks()
    expect(names).toContain('smoke')
    for (const name of names) {
      expect(readFileSync(join(HERE, '..', 'checks', `${name}.ts`), 'utf8')).toMatch(/export default defineCheck\(/)
    }
  })

  it('pins the same playwright-core for the Windows install and for types', () => {
    const win: unknown = JSON.parse(readFileSync(join(HERE, '..', 'windows', 'package.json'), 'utf8'))
    const local: unknown = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
    const pin = (v: unknown, key: string): unknown =>
      typeof v === 'object' && v !== null && key in v ? (v as Record<string, Record<string, unknown>>)[key]?.['playwright-core'] : undefined
    expect(pin(win, 'dependencies')).toBe(pin(local, 'devDependencies'))
  })
})
