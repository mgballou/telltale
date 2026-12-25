// The environment the driver gives runs.exe.

export interface LaunchOptions {
  readonly profile: string
  /** DevTools port. */
  readonly port: number
  /** Give the app Windows system folders as its whole PATH, as on a PC with no developer tools. */
  readonly barePath: boolean
  /** Extra switches for the webview. */
  readonly browserArgs: readonly string[]
}

/** The webview reads the joined switches as one command line, where an unquoted value ends at its first space. */
function quoted(arg: string): string {
  return arg.replace(/^(--[^=]+=)(.*\s.*)$/, '$1"$2"')
}

export function launchEnv(base: Readonly<Record<string, string | undefined>>, options: LaunchOptions): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    // Windows reads names without case, so `Path` would still reach the app beside `PATH`.
    if (value !== undefined && !(options.barePath && key.toLowerCase() === 'path')) env[key] = value
  }
  if (options.barePath) {
    const root = base['SystemRoot'] ?? base['SYSTEMROOT'] ?? 'C:\\Windows'
    env['PATH'] = [`${root}\\System32`, root, `${root}\\System32\\Wbem`].join(';')
  }
  env['RUNS_PROFILE'] = options.profile
  env['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = [`--remote-debugging-port=${String(options.port)}`, ...options.browserArgs.map(quoted)].join(' ')
  return env
}
