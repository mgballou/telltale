// How `scan --cold` judges the first scan of the made-up corpus, and what it keeps for `scan --warm`.

import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const CORPUS_RUNS = 10_000
const TIME_LIMIT_MS = 30_000
const MEMORY_LIMIT_BYTES = 1_000_000_000

export interface FirstScan {
  /** Runs the corpus manifest says it wrote. */
  readonly manifestRuns: number
  /** Runs the saved snapshot holds. */
  readonly savedRuns: number
  readonly wallMs: number
  /** The largest working set of the app's processes sampled at one time. */
  readonly peakBytes: number
  readonly processes: number
}

/** Throws unless every run was saved and both targets are met. A time for part of the corpus says nothing, so the count is first. */
export function judgeFirstScan(scan: FirstScan): void {
  if (scan.manifestRuns !== CORPUS_RUNS || scan.savedRuns !== scan.manifestRuns) {
    throw new Error(`The 10,000-run corpus wrote ${String(scan.manifestRuns)} runs; the snapshot saved ${String(scan.savedRuns)}`)
  }
  const missed: string[] = []
  if (scan.wallMs >= TIME_LIMIT_MS) missed.push(`time ${(scan.wallMs / 1000).toFixed(1)} s is not under 30 s`)
  if (scan.processes === 0 || scan.peakBytes === 0) missed.push('Windows did not report the scan process working sets')
  else if (scan.peakBytes >= MEMORY_LIMIT_BYTES) missed.push(`peak ${(scan.peakBytes / 1e6).toFixed(1)} MB is not under 1 GB`)
  if (missed.length > 0) throw new Error(missed.join('; '))
}

/** One `scan-progress`, at its time in the page. */
export interface ProgressAt {
  readonly at: number
  readonly sourceId: string
  readonly filesDone: number
  readonly runsIndexed: number
}

export interface Movement {
  /** The longest the count stood still, from the scan's start to its end, and when that began. */
  readonly longestStillMs: number
  readonly stillFromMs: number
  /** Times a source's count went down. */
  readonly backward: number
  /** From the scan's start to the first run in the index; null when none came. */
  readonly firstRunMs: number | null
  /** From the scan's start to the last log opened. */
  readonly lastOpenedMs: number
}

/** How the count a person watches (logs opened and runs ready, over every source) moved during a scan. */
export function movementOf(progress: readonly ProgressAt[], startedAt: number, finishedAt: number): Movement {
  const held = new Map<string, ProgressAt>()
  let moved = startedAt
  let longest = { ms: 0, from: 0 }
  let backward = 0
  let firstRunMs: number | null = null
  let lastOpenedMs = 0
  const still = (until: number): void => {
    if (until - moved > longest.ms) longest = { ms: until - moved, from: moved - startedAt }
  }
  for (const p of progress) {
    const was = held.get(p.sourceId)
    const files = p.filesDone - (was?.filesDone ?? 0)
    const runs = p.runsIndexed - (was?.runsIndexed ?? 0)
    held.set(p.sourceId, p)
    if (files < 0 || runs < 0) backward += 1
    if (files === 0 && runs === 0) continue
    still(p.at)
    moved = p.at
    if (files > 0) lastOpenedMs = p.at - startedAt
    if (runs > 0) firstRunMs ??= p.at - startedAt
  }
  still(finishedAt)
  return { longestStillMs: longest.ms, stillFromMs: longest.from, backward, firstRunMs, lastOpenedMs }
}

/**
 * Sets a profile's source list aside and leaves an empty one, so the app starts and reads nothing.
 * The launch would otherwise scan, and save an index, before the check can watch. Returns a
 * function that puts the list back.
 */
export function holdSources(config: string): () => void {
  const held = `${config}.held`
  renameSync(config, held)
  writeFileSync(config, `${JSON.stringify({ format: 1, sources: [] })}\n`)
  return () => {
    renameSync(held, config)
  }
}

/** The WSL reader's index files in a data folder (`wsl-index-<distro>.json`). */
export const wslIndexesIn = (dir: string): readonly string[] =>
  existsSync(dir) ? readdirSync(dir).filter((n) => /^wsl-index-.+\.json$/.test(n)) : []

/**
 * Copies a cold scan's snapshot, source list and WSL index to where `scan --warm` starts from,
 * `keep` being the snapshot's place there. A corpus scan keeps nothing: its sources are in a
 * profile the check deletes. Returns the names of the WSL index files copied.
 */
export function keepWarmSeed(profile: string, keep: string, corpus: boolean): readonly string[] {
  if (corpus) return []
  const dir = dirname(keep)
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(profile, 'data', 'scan-index.json'), keep)
  // A warm launch is a relaunch: it needs the saved source list too.
  const config = join(profile, 'config', 'sources.json')
  if (existsSync(config)) copyFileSync(config, join(dir, 'sources.json'))
  // The WSL reader keeps its own index beside it; a warm launch needs both.
  const indexes = wslIndexesIn(join(profile, 'data'))
  for (const name of indexes) copyFileSync(join(profile, 'data', name), join(dir, name))
  return indexes
}
