// Path and user helpers for a WSL host that drives Windows programs.

import { existsSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { resolve } from 'node:path'

export function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
}

export function toWindowsPath(path: string, distro: string = wslDistro()): string {
  if (isWindowsPath(path)) return path
  const absolute = resolve(path)
  const drive = /^\/mnt\/([a-z])(\/.*)?$/.exec(absolute)
  if (drive !== null) {
    const rest = (drive[2] ?? '').slice(1).replaceAll('/', '\\')
    return `${(drive[1] ?? '').toUpperCase()}:\\${rest}`
  }
  return `\\\\wsl.localhost\\${distro}${absolute.replaceAll('/', '\\')}`
}

export function toWslPath(path: string, distro: string = wslDistro()): string {
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(path)
  if (drive !== null) {
    return `/mnt/${(drive[1] ?? '').toLowerCase()}/${(drive[2] ?? '').replaceAll('\\', '/')}`.replace(/\/$/, '')
  }
  const prefix = `\\\\wsl.localhost\\${distro}`
  if (path.toLowerCase().startsWith(prefix.toLowerCase())) {
    return path.slice(prefix.length).replaceAll('\\', '/') || '/'
  }
  return path
}

export function wslDistro(): string {
  const name = process.env['WSL_DISTRO_NAME']
  return name !== undefined && name !== '' ? name : 'Ubuntu'
}

/** The Windows account whose profile holds the Rust build, as `apps/runs/scripts/win.py` finds it. */
export function windowsUser(): string {
  const wslUser = process.env['USER'] ?? userInfo().username
  if (existsSync(`/mnt/c/Users/${wslUser}`)) return wslUser
  try {
    for (const entry of readdirSync('/mnt/c/Users').sort()) {
      if (existsSync(`/mnt/c/Users/${entry}/.cargo/bin/cargo.exe`)) return entry
    }
  } catch {
    // No /mnt/c: the caller's error says what is missing.
  }
  return wslUser
}

/** The exe `win.py build` writes: `RUNS_CARGO_TARGET_DIR` moves its build folder, so this follows. */
export function defaultExe(release: boolean): string {
  const profile = release ? 'release' : 'debug'
  const target = process.env['RUNS_CARGO_TARGET_DIR'] || `C:\\Users\\${windowsUser()}\\AppData\\Local\\run-explorer-build\\target`
  return `${target}\\${profile}\\runs.exe`
}

export function defaultPlaywrightDir(): string {
  return `C:\\Users\\${windowsUser()}\\AppData\\Local\\run-explorer-build\\check`
}

export function defaultOutRoot(): string {
  const base = process.env['XDG_CACHE_HOME'] ?? resolve(homedir(), '.cache')
  return resolve(base, 'run-explorer-lab', 'app-check')
}

/** True when `path` is `root` or inside it. */
export function isInside(root: string, path: string): boolean {
  const a = resolve(root)
  const b = resolve(path)
  return b === a || b.startsWith(a.endsWith('/') ? a : `${a}/`)
}
