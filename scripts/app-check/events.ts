// What the Windows-side driver tells the WSL-side host. The driver prints one
// JSON object per line on stdout; anything else on stdout is ignored.

export interface Job {
  readonly check: string
  /** Windows path of runs.exe. */
  readonly exe: string
  /** Launch with Windows system folders as the whole PATH. */
  readonly barePath?: boolean
  /** Windows path of the scratch profile (RUNS_PROFILE). */
  readonly profile: string
  /** Windows (UNC) path of the folder that receives screenshots and frames. */
  readonly outDir: string
  /** Seconds of window recording, or null for none. */
  readonly recordSeconds: number | null
  /** Seconds each wait in the check may take. */
  readonly timeoutSeconds: number
  readonly keepProfile: boolean
  /** Windows path of the folder that holds `node_modules/playwright-core`. */
  readonly playwrightDir: string
  /** The check's own options, from after its name on the command line. */
  readonly checkArgs?: readonly string[]
  /** The Windows session the app starts in, for failure messages. */
  readonly session?: number
  /** Address of the server the host started for this check (`companion.ts`). */
  readonly serverUrl?: string | undefined
}

export type DriverEvent =
  | { readonly kind: 'launch'; readonly pid: number; readonly port: number }
  | { readonly kind: 'step'; readonly name: string; readonly ok: true; readonly ms: number }
  | {
      readonly kind: 'step'
      readonly name: string
      readonly ok: false
      readonly ms: number
      readonly error: string
    }
  | { readonly kind: 'timing'; readonly name: string; readonly ms: number }
  | { readonly kind: 'info'; readonly name: string; readonly value: string }
  | { readonly kind: 'screenshot'; readonly file: string; readonly bytes: number }
  | { readonly kind: 'frames'; readonly manifest: string; readonly count: number }
  | { readonly kind: 'done'; readonly ok: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Parse one stdout line; return null when it is not a driver event. */
export function parseEvent(line: string): DriverEvent | null {
  const text = line.trim()
  if (!text.startsWith('{')) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  const { kind } = raw
  switch (kind) {
    case 'launch':
      return typeof raw['pid'] === 'number' && typeof raw['port'] === 'number'
        ? { kind, pid: raw['pid'], port: raw['port'] }
        : null
    case 'step':
      if (typeof raw['name'] !== 'string' || typeof raw['ms'] !== 'number') return null
      if (raw['ok'] === true) return { kind, name: raw['name'], ok: true, ms: raw['ms'] }
      if (raw['ok'] === false && typeof raw['error'] === 'string') {
        return { kind, name: raw['name'], ok: false, ms: raw['ms'], error: raw['error'] }
      }
      return null
    case 'timing':
      return typeof raw['name'] === 'string' && typeof raw['ms'] === 'number'
        ? { kind, name: raw['name'], ms: raw['ms'] }
        : null
    case 'info':
      return typeof raw['name'] === 'string' && typeof raw['value'] === 'string'
        ? { kind, name: raw['name'], value: raw['value'] }
        : null
    case 'screenshot':
      return typeof raw['file'] === 'string' && typeof raw['bytes'] === 'number'
        ? { kind, file: raw['file'], bytes: raw['bytes'] }
        : null
    case 'frames':
      return typeof raw['manifest'] === 'string' && typeof raw['count'] === 'number'
        ? { kind, manifest: raw['manifest'], count: raw['count'] }
        : null
    case 'done':
      return typeof raw['ok'] === 'boolean' ? { kind, ok: raw['ok'] } : null
    default:
      return null
  }
}

export interface FrameEntry {
  readonly file: string
  /** Milliseconds since recording started. */
  readonly tMs: number
}

export interface FrameManifest {
  readonly frames: readonly FrameEntry[]
  /** Milliseconds from the start of the recording to its end. */
  readonly endMs: number
}

export function isFrameManifest(value: unknown): value is FrameManifest {
  if (!isRecord(value) || typeof value['endMs'] !== 'number') return false
  const frames = value['frames']
  return (
    Array.isArray(frames) &&
    frames.every(
      (f: unknown) => isRecord(f) && typeof f['file'] === 'string' && typeof f['tMs'] === 'number',
    )
  )
}
