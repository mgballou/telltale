import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'

/** A caller-supplied profile may be missing or empty, but app-check must never own its contents. */
export function assertDisposableProfile(profile: string): void {
  if (!existsSync(profile)) return
  if (!statSync(profile).isDirectory()) throw new Error('The supplied profile path is not a directory')
  if (readdirSync(profile).length > 0) throw new Error('The supplied profile directory is not empty')
}

/** Applies the check's profile preparation only after the directory passes the safety gate. */
export function prepareProfile(profile: string, prepare: (profile: string) => void): void {
  assertDisposableProfile(profile)
  mkdirSync(profile, { recursive: true })
  prepare(profile)
}
