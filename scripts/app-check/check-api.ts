// What a check module sees. Checks run under Windows Node, next to the app.
// A new check is one file in `checks/`, named for the command, that default-exports `defineCheck(...)`.

import type { Page } from 'playwright-core'

export interface CheckContext {
  /** The app's webview, attached over the DevTools port. */
  readonly page: Page
  /** Windows path of the app's scratch profile. */
  readonly profile: string
  /** Windows path of the check's output folder, outside the repo: screenshots and anything the check writes. */
  readonly outDir: string
  /** Whether the app got Windows system folders as its whole PATH (`--bare-path`). */
  readonly barePath: boolean
  /** Process id of runs.exe. */
  readonly pid: number
  /** Seconds a wait may take before the step fails. */
  readonly timeoutSeconds: number
  /** The check's own options, each one of `Check.flags`. */
  readonly args: readonly string[]
  /** Address of the server the host started for this check (`companion.ts`), or null. */
  readonly serverUrl: string | null
  /** Run a named step. A throw fails the check and names this step. */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>
  /** Save a PNG of the window into the output folder; returns the file name. */
  screenshot(name: string): Promise<string>
  /** Report a timing in milliseconds. */
  timing(name: string, ms: number): void
  /** Report a fact the person running the check should see. */
  info(name: string, value: string): void
  /** Milliseconds from launching runs.exe to the end of a `performance.mark`, or null if the page never set it. */
  msFromLaunchToMark(markName: string): Promise<number | null>
  /** The OS title of runs.exe's main window. */
  windowTitle(): string
}

export interface Check {
  readonly description: string
  /** The options the check takes after its name (`scan --cold`). Any other fails before launch. */
  readonly flags?: readonly string[]
  /** Fills the scratch profile before the app starts, as a profile from an earlier launch would be. */
  prepare?(profile: string, args: readonly string[]): void
  /** Extra switches for the webview, read before the app starts. */
  browserArgs?(profile: string): readonly string[]
  run(ctx: CheckContext): Promise<void>
}

export function defineCheck(check: Check): Check {
  return check
}

export function isCheck(value: unknown): value is Check {
  return (
    typeof value === 'object' &&
    value !== null &&
    'description' in value &&
    typeof value.description === 'string' &&
    'run' in value &&
    typeof value.run === 'function'
  )
}
