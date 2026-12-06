/**
 * Reads a folder of status-line drops. Node only: it walks a directory and
 * stats files. The parse itself is the pure `dropOf` in `../status-drop.ts`.
 *
 * Lifted from `helm-core/packages/harness/src/status-drop.ts`
 * (`readStatusDrop`).
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { Instant } from '../primitives.js'
import { instant } from '../primitives.js'
import type { KeyedStatusDrop } from '../status-drop.js'
import { dropKeyOfName, dropOf } from '../status-drop.js'

/**
 * Every payload under `dir`, one per `.json` file, in the order the directory
 * listed them. `now` is the reader's clock.
 *
 * **Freshness is the file's modification time, clamped to `now`.** The payload
 * carries no timestamp, so `writtenAt` is `mtimeMs`. A file stamped later than
 * `now` is a clock disagreement. Nothing can have been written after it was
 * read, so it gets `now`, as every other instant is measured against the
 * reader's clock.
 *
 * **A folder that is not there is no drops, not an error.** The drop is
 * optional. The same holds for a file that vanished between the listing and
 * the read, and for one holding something that is not a payload: one bad file
 * does not stop the sweep for the rest.
 *
 * Every `.json` file is a drop, and its key is its name without the
 * extension. A pane-named file (`w4R-p1`) and a session-named one
 * (`session-<uuid>`) both come back. `splitDropKey` says which kind a key is.
 */
export async function readStatusDrop(
  dir: string,
  now: Instant,
): Promise<readonly KeyedStatusDrop[]> {
  let names: readonly string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }

  const drops: KeyedStatusDrop[] = []
  for (const name of names) {
    const key = dropKeyOfName(name)
    if (key === null) continue

    const path = join(dir, name)
    let raw: string
    let writtenAt: Instant
    try {
      const [text, stamped] = await Promise.all([readFile(path, 'utf8'), stat(path)])
      raw = text
      writtenAt = instant(Math.min(Math.round(stamped.mtimeMs), now))
    } catch {
      continue
    }

    const drop = dropOf(raw, writtenAt)
    if (drop !== null) drops.push({ key, ...drop })
  }
  return drops
}
