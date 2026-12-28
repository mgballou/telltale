// A source's id and the path rules behind it. `SourceId` is a
// hash of the normalized root, so the same folder gets the same id on every launch, however
// the picker or a WSL listing spelled it, and two spellings of one folder count as one source.

import { sourceId } from 'agent-logs'
import type { SourceId } from 'agent-logs'

const WSL_SHARE = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(.*)$/i
const VERBATIM_UNC = /^\\\\\?\\UNC\\/i

const isWindowsShaped = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}/.test(path)

/** A path as a Mac writes it: one leading `/`. The Windows app opens no such folder. */
export const isLocalPath = (path: string): boolean => /^\/(?!\/)/.test(path)

/** The segments of `rest`, without empty and `.` segments. */
const segmentsOf = (rest: string, sep: RegExp): string[] => rest.split(sep).filter((s) => s.length > 0 && s !== '.')

/**
 * One spelling per folder. A Windows path takes backslashes and no verbatim prefix, and
 * folds case, as Windows does; `\\wsl$\` becomes `\\wsl.localhost\`, and only the share
 * part folds case, since the distro's own folders keep theirs. A POSIX path keeps case.
 * Neither keeps a trailing separator or an empty or `.` segment. It reads no disk.
 */
export function normalizedRoot(path: string): string {
  const trimmed = path.trim()
  if (!isWindowsShaped(trimmed)) return `/${segmentsOf(trimmed, /\/+/).join('/')}`
  let p = trimmed.replace(/\//g, '\\')
  if (VERBATIM_UNC.test(p)) p = `\\\\${p.slice(8)}`
  else if (p.startsWith('\\\\?\\')) p = p.slice(4)
  const wsl = WSL_SHARE.exec(p)
  if (wsl !== null) {
    const distro = (wsl[1] ?? '').toLowerCase()
    const below = segmentsOf(wsl[2] ?? '', /\\+/)
    return [`\\\\wsl.localhost\\${distro}`, ...below].join('\\')
  }
  if (p.startsWith('\\\\')) return `\\\\${segmentsOf(p.slice(2), /\\+/).join('\\')}`.toLowerCase()
  const [drive = '', ...rest] = segmentsOf(p, /\\+/)
  return [drive, ...rest].join('\\').toLowerCase() + (rest.length === 0 ? '\\' : '')
}

/** The separator a normalized root uses. */
const sepOf = (normalized: string): string => (normalized.startsWith('/') ? '/' : '\\')

/** True when normalized `inner` is `outer` or sits below it. */
export function isWithin(inner: string, outer: string): boolean {
  if (inner === outer) return true
  const sep = sepOf(outer)
  if (sepOf(inner) !== sep) return false
  const prefix = outer.endsWith(sep) ? outer : `${outer}${sep}`
  return inner.startsWith(prefix)
}

const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const MASK = 0xffffffffffffffffn

/** 64-bit FNV-1a over the UTF-8 bytes of `text`, as 16 hex digits. Pure and synchronous. */
export function fnv1a64(text: string): string {
  let hash = FNV_OFFSET
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte)
    hash = (hash * FNV_PRIME) & MASK
  }
  return hash.toString(16).padStart(16, '0')
}

/** The id of the source at `rootPath`: `src-` and the hash of its normalized root. */
export const sourceIdOf = (rootPath: string): SourceId => sourceId(`src-${fnv1a64(normalizedRoot(rootPath))}`)
