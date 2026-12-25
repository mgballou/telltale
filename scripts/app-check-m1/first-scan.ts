// How `scan --cold` judges the first scan of the made-up corpus, and what it keeps for `scan --warm`.

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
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
