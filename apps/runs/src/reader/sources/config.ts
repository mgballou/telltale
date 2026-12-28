// The sources config: the saved list of sources, kept as JSON in the profile's
// config folder (`sources.json`, written by Rust's `sources_config_write`). Each entry
// keeps its root, runner, label, the host it lives on and when its last scan
// finished. Everything here is pure: the reader service reads and writes the bytes.

import { absPath, isAbsolutePath, sourceId } from 'agent-logs'
import type { AbsPath, Source, SourceId } from 'agent-logs'

import type { ApiError } from '../api'
import type { SourceHost } from '../host'
import { invalid } from '../wire'
import type { Checked } from '../wire'
import { isWithin, normalizedRoot, sourceIdOf } from './id'

export const SOURCES_CONFIG_FORMAT = 1

export type SourceRunner = Source['runner']

export interface SourceEntry {
  readonly id: SourceId
  readonly rootPath: AbsPath
  readonly runner: SourceRunner
  readonly label: string
  /** Where the folder's logs were written, so git runs where their paths make sense; null when unknown. */
  readonly host: SourceHost | null
  /** Epoch ms. */
  readonly addedAt: number
  /** Epoch ms when its last scan finished; null before the first. */
  readonly lastScannedAt: number | null
}

export interface SourcesConfig {
  readonly format: typeof SOURCES_CONFIG_FORMAT
  readonly sources: readonly SourceEntry[]
  /** Removed sources whose stored copies still need deletion. */
  readonly pendingSourceDeletions?: readonly SourceId[]
  /** Ignore native registrations of removed sources until they are explicitly added again. */
  readonly removedSources?: readonly SourceId[]
  /** Persisted choices only; estimates and byte totals are recomputed from the index and store. */
  readonly storagePolicy?: { readonly keepCopy: boolean; readonly excludePatterns: readonly string[]; readonly purgeStoredCopy?: boolean }
}

export const DEFAULT_STORAGE_POLICY: NonNullable<SourcesConfig['storagePolicy']> = { keepCopy: false, excludePatterns: [] }
export const EMPTY_CONFIG: SourcesConfig = { format: SOURCES_CONFIG_FORMAT, sources: [], storagePolicy: DEFAULT_STORAGE_POLICY }

/** What the bytes held: no file yet, a config, or something that is not one. */
export type ConfigRead =
  | { readonly state: 'none' }
  | { readonly state: 'loaded'; readonly config: SourcesConfig; readonly dropped: number }
  | { readonly state: 'unreadable' }

const RUNNERS: readonly SourceRunner[] = ['claude_code', 'codex', 'agy', 'mixed']

type Loose = Readonly<Record<string, unknown>>
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPatterns = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((pattern) => typeof pattern === 'string' && pattern.length > 0 && pattern.trim() === pattern)

function hostOf(v: unknown): SourceHost | null {
  if (!isObject(v)) return null
  if (v['kind'] === 'windows' || v['kind'] === 'local') return { kind: v['kind'] }
  const { distro, home } = v
  if (v['kind'] === 'wsl' && typeof distro === 'string' && typeof home === 'string') return { kind: 'wsl', distro, home }
  return null
}

const timeOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)

/** One saved entry, or null. The id is worked out again from the root, never trusted. */
function entryOf(v: unknown): SourceEntry | null {
  if (!isObject(v)) return null
  const { rootPath, runner, label } = v
  if (typeof rootPath !== 'string' || !isAbsolutePath(rootPath)) return null
  const known = RUNNERS.find((r) => r === runner)
  if (known === undefined || typeof label !== 'string' || !checkLabel(label, 'label').ok) return null
  return {
    id: sourceIdOf(rootPath),
    rootPath: absPath(rootPath),
    runner: known,
    label,
    host: hostOf(v['host']),
    addedAt: timeOf(v['addedAt']) ?? 0,
    lastScannedAt: timeOf(v['lastScannedAt']),
  }
}

function savedSourceIds(value: unknown): readonly SourceId[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && /^src-[0-9a-f]{16}$/u.test(id)).map(sourceId))]
}

/** Reads the saved config. An entry that fails its check, or repeats a root, is dropped and counted. */
export function readSourcesConfig(bytes: Uint8Array): ConfigRead {
  if (bytes.length === 0) return { state: 'none' }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return { state: 'unreadable' }
  }
  if (!isObject(parsed) || parsed['format'] !== SOURCES_CONFIG_FORMAT || !Array.isArray(parsed['sources'])) {
    return { state: 'unreadable' }
  }
  const raw: readonly unknown[] = parsed['sources']
  const sources: SourceEntry[] = []
  for (const item of raw) {
    const entry = entryOf(item)
    if (entry !== null && sources.every((s) => s.id !== entry.id)) sources.push(entry)
  }
  const savedPolicy = parsed['storagePolicy']
  const storagePolicy =
    isObject(savedPolicy) &&
    typeof savedPolicy['keepCopy'] === 'boolean' &&
    isPatterns(savedPolicy['excludePatterns'])
      ? { keepCopy: savedPolicy['keepCopy'], excludePatterns: savedPolicy['excludePatterns'], ...(savedPolicy['purgeStoredCopy'] === true ? { purgeStoredCopy: true } : {}) }
      : DEFAULT_STORAGE_POLICY
  const pendingSourceDeletions = savedSourceIds(parsed['pendingSourceDeletions'])
  // Earlier builds only recorded removals of WSL sources.
  const removedSources = [...new Set([
    ...savedSourceIds(parsed['removedSources']),
    ...savedSourceIds(parsed['removedWslSources']),
  ])]
  const config: SourcesConfig = {
    format: SOURCES_CONFIG_FORMAT,
    sources,
    storagePolicy,
    ...(pendingSourceDeletions.length > 0 ? { pendingSourceDeletions } : {}),
    ...(removedSources.length > 0 ? { removedSources } : {}),
  }
  return { state: 'loaded', config, dropped: raw.length - sources.length }
}

export const encodeSourcesConfig = (config: SourcesConfig): Uint8Array =>
  new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`)

/* ------------------------------------------------------------ the rules -- */

const DEFAULT_ROOTS: readonly { readonly tail: readonly string[]; readonly runner: SourceRunner }[] = [
  { tail: ['.claude', 'projects'], runner: 'claude_code' },
  { tail: ['.codex', 'sessions'], runner: 'codex' },
  { tail: ['.gemini', 'antigravity-cli'], runner: 'agy' },
]

const segments = (path: string): string[] => path.split(/[\\/]+/).filter((s) => s.length > 0)

/** A folder ending in one runner's default root is that runner's; any other is `mixed`. */
export function runnerOfRoot(rootPath: string): SourceRunner {
  const parts = segments(rootPath.trim()).map((s) => s.toLowerCase())
  for (const { tail, runner } of DEFAULT_ROOTS) {
    const end = parts.slice(-tail.length)
    if (end.length === tail.length && end.every((s, i) => s === tail[i])) return runner
  }
  return 'mixed'
}

const LOCAL = /^(?:[A-Za-z]:[\\/]|\/|[\\/]{2}(?:wsl\.localhost|wsl\$|\?)[\\/])/i

/**
 * A new source's label (api `addSource`): the machine's name for a folder on this
 * machine (a drive, a WSL share, a POSIX path), else the folder's last path segment.
 */
export function defaultLabelOf(rootPath: string, machineName: string | null): string {
  const name = machineName?.trim() ?? ''
  if (name.length > 0 && LOCAL.test(rootPath.trim())) return name
  return segments(rootPath).at(-1) ?? rootPath.trim()
}

/** A label must be non-empty and carry no space at either end (api `relabelSource`). */
export function checkLabel(label: unknown, field: string): Checked<string> {
  if (typeof label !== 'string') return { ok: false, error: invalid(field, 'A label is a string') }
  if (label.trim().length === 0) return { ok: false, error: invalid(field, 'A label may not be blank') }
  if (label.trim() !== label) return { ok: false, error: invalid(field, 'A label may not start or end with a space') }
  return { ok: true, value: label }
}

/** `source-exists` for the same root, `source-overlaps` for a root inside another or holding one, else null. */
export function conflictOf(config: SourcesConfig, rootPath: string): ApiError | null {
  const id = sourceIdOf(rootPath)
  const same = config.sources.find((s) => s.id === id)
  if (same !== undefined) return { kind: 'source-exists', sourceId: same.id }
  const mine = normalizedRoot(rootPath)
  for (const s of config.sources) {
    const theirs = normalizedRoot(s.rootPath)
    if (isWithin(mine, theirs) || isWithin(theirs, mine)) return { kind: 'source-overlaps', sourceId: s.id, path: s.rootPath }
  }
  return null
}

/** A recovered-history folder (`~/.almanac/<name>-recovered`): flagged, untrusted. */
export const isRecoveredHistory = (rootPath: string): boolean =>
  /(^|\/)\.almanac\/[^/]+-recovered(\/|$)/.test(segments(rootPath.toLowerCase()).join('/'))

export interface NewSource {
  readonly rootPath: AbsPath
  readonly runner: SourceRunner
  readonly label: string
  readonly host: SourceHost | null
}

/** `config` with `added` at the end, or the conflict that stops it. */
export function withSource(config: SourcesConfig, added: NewSource, now: number): Checked<{ config: SourcesConfig; entry: SourceEntry }> {
  const conflict = conflictOf(config, added.rootPath)
  if (conflict !== null) return { ok: false, error: conflict }
  const entry: SourceEntry = { id: sourceIdOf(added.rootPath), ...added, addedAt: now, lastScannedAt: null }
  return { ok: true, value: { config: { ...config, sources: [...config.sources, entry] }, entry } }
}

/** `config` with each entry `change` returns for it. */
export function mapEntries(config: SourcesConfig, change: (entry: SourceEntry) => SourceEntry): SourcesConfig {
  return { ...config, sources: config.sources.map(change) }
}

export const withoutSource = (config: SourcesConfig, id: SourceId): SourcesConfig => ({
  ...config,
  sources: config.sources.filter((s) => s.id !== id),
})

/** One root a fresh profile starts with, as the window found it. */
export interface DefaultRoot {
  readonly path: string
  readonly runner: SourceRunner
  readonly host: SourceHost | null
}

/** What the window knows when the reader first starts: the machine's name and the default roots it found. */
export interface SourceDefaults {
  readonly machineName: string | null
  readonly roots: readonly DefaultRoot[]
}
