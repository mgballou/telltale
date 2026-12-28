// Which runs can bear on a goal. `deliveryViewOf` reads every run it is given, so a list of goals
// would read the whole index once for each. This keeps, for each pull request and commit, the runs
// whose marks name it, and hands `deliveryViewOf` only those a goal can reach. It may hand over a
// run too many, never one too few, so the answer is the same as over all runs.
//
// Commits are looked up by their first seven digits, which two commits can share. So a lookup only
// finds candidates: what `namingCommit` and `pullRequestsWith` return has passed `sameCommit` too.

import { sameCommit } from 'agent-logs'
import type { DeliveryMark, RunId, ScanIndexEntry } from 'agent-logs'

import type { DeliveryGoal } from './delivery-types'
import { isWork, marksIn, pullRequestsTiedTo } from './delivery-view'

/** Two spellings of one commit share their first seven digits, the fewest a commit id has. */
const commitKey = (commit: string): string => commit.slice(0, 7)

const isAddress = (key: string): boolean => key.startsWith('https:')

const commitsIn = (mark: DeliveryMark): readonly string[] =>
  (mark.kind === 'pushed' ? [mark.from, mark.to] : 'commit' in mark ? [mark.commit] : []).filter((commit) => commit !== null)

export function keysOf(mark: DeliveryMark): readonly string[] {
  const pullRequest = 'pullRequest' in mark ? mark.pullRequest : null
  return [...(pullRequest === null ? [] : [pullRequest]), ...commitsIn(mark).map(commitKey)]
}

interface Touch {
  readonly place: number                          // the run's place in the index
  readonly mark: DeliveryMark
}

export class DeliveryNear {
  readonly #entries: readonly ScanIndexEntry[]
  readonly #places = new Map<RunId, number>()
  readonly #touches = new Map<string, Touch[]>()

  constructor(entries: readonly ScanIndexEntry[]) {
    this.#entries = entries
    for (const [place, entry] of entries.entries()) {
      this.#places.set(entry.runId, place)
      for (const mark of marksIn(entry)) {
        for (const key of keysOf(mark)) {
          const held = this.#touches.get(key)
          if (held === undefined) this.#touches.set(key, [{ place, mark }])
          else held.push({ place, mark })
        }
      }
    }
  }

  entry(id: RunId): ScanIndexEntry | undefined {
    return this.#entries[this.#places.get(id) ?? -1]
  }

  /** The runs with a mark that names this pull request, in the index's order. */
  naming(address: string): readonly ScanIndexEntry[] {
    return this.#at((this.#touches.get(address) ?? []).map((t) => t.place))
  }

  /** The runs with a mark that names this commit, in the index's order. */
  namingCommit(commit: string): readonly ScanIndexEntry[] {
    return this.#at((this.#touches.get(commitKey(commit)) ?? []).filter(({ mark }) => commitsIn(mark).some((c) => sameCommit(c, commit))).map((t) => t.place))
  }

  /** Every run that can bear on this goal, in the index's order. */
  of({ links, records }: DeliveryGoal): readonly ScanIndexEntry[] {
    const places = new Set<number>()
    const keys = new Set<string>()
    const take = (id: RunId | null): number | undefined => {
      const place = id === null ? undefined : this.#places.get(id)
      if (place !== undefined) places.add(place)
      return place
    }
    for (const link of links) {
      if (link.kind === 'pull-request') keys.add(link.address)
      else if (link.kind === 'commit') keys.add(commitKey(link.commit))
      else {
        const entry = this.#entries[take(link.runId) ?? -1]
        if (entry !== undefined) for (const mark of marksIn(entry)) for (const key of keysOf(mark)) keys.add(key)
      }
    }
    for (const record of records) take(record.runId)
    this.#follow(keys, places)
    return this.#at([...places])
  }

  /** The pull requests that work ties to this commit, straight or through other commits. */
  pullRequestsWith(commit: string): readonly string[] {
    const keys = new Set([commitKey(commit)])
    const places = new Set<number>()
    this.#follow(keys, places)
    return [...keys].some(isAddress) ? pullRequestsTiedTo(commit, this.#at([...places])) : []
  }

  /** Adds every key that work ties to `keys`, and the place of each run that names one. */
  #follow(keys: Set<string>, places: Set<number>): void {
    // A set hands over what is added while it is read, so this follows each new key too.
    for (const key of keys) {
      for (const { place, mark } of this.#touches.get(key) ?? []) {
        places.add(place)
        if (isWork(mark)) for (const next of keysOf(mark)) keys.add(next)
      }
    }
  }

  #at(places: readonly number[]): readonly ScanIndexEntry[] {
    return [...new Set(places)].sort((a, b) => a - b).flatMap((place) => this.#entries[place] ?? [])
  }
}
