// Command line of `node scripts/app-check.mjs <check> [options]`.

export interface Options {
  readonly check: string | null
  readonly list: boolean
  readonly help: boolean
  readonly build: boolean
  readonly release: boolean
  readonly exe: string | null
  /** Launch with Windows system folders as the whole PATH. */
  readonly barePath: boolean
  readonly profile: string | null
  readonly out: string | null
  readonly recordSeconds: number | null
  readonly timeoutSeconds: number
  readonly keepProfile: boolean
  readonly lock: boolean
  readonly lockSeconds: number
  /** Options after the check name that app-check does not know: the check's own (`Check.flags`). */
  readonly checkArgs: readonly string[]
}

export class UsageError extends Error {}

export const USAGE = `Usage: node scripts/app-check.mjs <check> [options]
       node scripts/app-check.mjs --list

Launches the built Windows app with a scratch profile, attaches to its webview,
runs the named check, and closes the app. Exits 1 and names the step that failed.

Options:
  --record <seconds>   Save an MP4 of the window, at least this long
  --out <dir>          Folder for screenshots and recordings (default: ~/.cache/run-explorer-lab/app-check)
  --build              Build the app first (apps/runs/scripts/win.py build)
  --release            Use the release build
  --exe <path>         Use another runs.exe (Windows or WSL path), such as an installed one
  --bare-path          Give the app Windows system folders as its whole PATH
  --profile <path>     Scratch profile directory (Windows or WSL path; default: Windows temp)
  --timeout <seconds>  Longest a wait in the check may take, unless the check sets its own
                       (default 30). The app's webview always gets 30 s to appear.
  --keep-profile       Leave the scratch profile folder in place
  --lock-timeout <s>   Longest to wait for the shared browser lock (default 120)
  --no-lock            Do not take the shared browser lock
  --list               List the checks
  -h, --help           Show this text

An option after the check name that is not listed here goes to the check, which
refuses any it does not take (scan --cold).
`

function positiveNumber(flag: string, value: string | undefined): number {
  const n = Number(value)
  if (value === undefined || value.trim() === '' || !Number.isFinite(n) || n <= 0) {
    throw new UsageError(`${flag} needs a positive number, got ${value === undefined ? 'nothing' : `"${value}"`}`)
  }
  return n
}

function text(flag: string, value: string | undefined): string {
  if (value === undefined || value === '') throw new UsageError(`${flag} needs a value`)
  return value
}

export function parseArgs(argv: readonly string[]): Options {
  let check: string | null = null
  let list = false
  let help = false
  let build = false
  let release = false
  let exe: string | null = null
  let barePath = false
  let profile: string | null = null
  let out: string | null = null
  let recordSeconds: number | null = null
  let timeoutSeconds = 30
  let keepProfile = false
  let lock = true
  let lockSeconds = 120
  const checkArgs: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    const inline = arg.startsWith('--') ? arg.indexOf('=') : -1
    const flag = inline >= 0 ? arg.slice(0, inline) : arg
    const next = (): string | undefined => {
      if (inline >= 0) return arg.slice(inline + 1)
      i += 1
      return argv[i]
    }
    switch (flag) {
      case '--list':
        list = true
        break
      case '-h':
      case '--help':
        help = true
        break
      case '--build':
        build = true
        break
      case '--release':
        release = true
        break
      case '--bare-path':
        barePath = true
        break
      case '--keep-profile':
        keepProfile = true
        break
      case '--no-lock':
        lock = false
        break
      case '--lock-timeout':
        lockSeconds = positiveNumber(flag, next())
        break
      case '--exe':
        exe = text(flag, next())
        break
      case '--profile':
        profile = text(flag, next())
        break
      case '--out':
        out = text(flag, next())
        break
      case '--record':
        recordSeconds = positiveNumber(flag, next())
        break
      case '--timeout':
        timeoutSeconds = positiveNumber(flag, next())
        break
      default:
        if (flag.startsWith('-') && check !== null) {
          checkArgs.push(arg)
          break
        }
        if (flag.startsWith('-')) throw new UsageError(`Unknown option ${flag}`)
        if (check !== null) throw new UsageError(`Only one check per run; got "${check}" and "${arg}"`)
        check = arg
    }
  }
  return { check, list, help, build, release, exe, barePath, profile, out, recordSeconds, timeoutSeconds, keepProfile, lock, lockSeconds, checkArgs }
}
