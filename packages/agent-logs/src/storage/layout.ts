/**
 * Where a copy lands: below the home it came from, as the runner laid it out
 * (`home/.claude/projects/<slug>/...`), so each home keeps its own folder. A source outside
 * every home goes under `sources/<sourceId>/`, relative to its root.
 */

import type { AbsPath, SourceId } from '../primitives.js'
import { storedParts } from './guard.js'

/** A home folder, and the folder under storage that mirrors it: `home`, `wsl-ubuntu`. */
export interface StorageHome {
  readonly folder: string
  readonly path: AbsPath
}

const slashed = (path: string): string => path.replaceAll('\\', '/').replace(/\/+$/, '')

const isWindowsShaped = (path: string): boolean => /^[A-Za-z]:\/|^\/\//.test(path)

/** `path` relative to `dir`, or `null` when it is not inside. A Windows path folds case. */
function below(path: string, dir: string): string | null {
  const inner = slashed(path)
  const outer = `${slashed(dir)}/`
  const head = inner.slice(0, outer.length)
  const same = isWindowsShaped(outer) ? head.toLowerCase() === outer.toLowerCase() : head === outer
  return same && inner.length > outer.length ? inner.slice(outer.length) : null
}

/** A source id as one folder name. */
const folderOf = (id: SourceId): string => id.replace(/[^A-Za-z0-9._-]/g, '_')

export function storedPathOf(
  original: AbsPath,
  source: { readonly id: SourceId; readonly rootPath: AbsPath },
  homes: readonly StorageHome[],
): string {
  // The longest home wins, should one sit inside another.
  const inHome = [...homes]
    .sort((a, b) => b.path.length - a.path.length)
    .flatMap((home) => {
      const rest = below(original, home.path)
      return rest === null ? [] : [`${home.folder}/${rest}`]
    })[0]
  const stored = inHome ?? `sources/${folderOf(source.id)}/${below(original, source.rootPath) ?? slashed(original)}`
  return storedParts(stored).join('/')
}
