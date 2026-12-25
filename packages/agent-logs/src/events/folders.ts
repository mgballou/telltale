/**
 * The folders a log's lines name, for never-copy (`storage/plan.ts`).
 *
 * The event parsers keep only what a screen shows, and drop a line they do not know. The copy
 * takes every line, so each one is looked at here, whatever the parser made of it:
 *
 * - A folder key counts at any depth, in an accepted record as in a refused line. A list of the
 *   places a runner writes one goes stale: each new record kind would be a hole.
 * - Skip Codex tool input schemas and accepted records’ content (`CONTENT_KEY`): message
 *   text, and what a tool was given or gave back. A `cwd` there is a tool's own argument, often
 *   relative, not where the session ran. A refused line has no known shape, so all of it counts.
 * - Only folder keys count. A folder a session was merely allowed to write to (Codex
 *   `writable_roots` and permission entries) is not one it ran in.
 * - A folder that is there but cannot be read as an absolute path sets `unread`: the caller
 *   must not take the folders it has for all of them.
 */

import type { JsonRecord } from '../head.js'
import { isRecord } from '../head.js'
import type { AbsPath } from '../primitives.js'
import { absPath, isAbsolutePath } from '../primitives.js'
import { pathOfFileUri } from '../agy-head.js'

/** Folders named by a log, the first first. */
export interface NamedFolders {
  readonly cwds: readonly AbsPath[]
  /** Something names a folder that is not in `cwds`, because it could not be read. */
  readonly unread: boolean
}

const FOLDER_KEY = /(?:cwd|workspace_?roots?|worktree_?path)$/i
const NAMES_A_FOLDER = /cwd|workspace_?root|worktree_?path/i
const CONTENT_KEY = /^(?:arguments|content|message|\w*inputs?|\w*output|\w*result)$/i

export class FolderTally {
  readonly #cwds = new Set<AbsPath>()
  #unread = false

  /** The folders of a record outside its content. Every record goes through here, accepted or not. */
  record(record: JsonRecord): void {
    this.#take(record['cwd'])
    const payload = record['payload']
    if (isRecord(payload)) this.#take(payload['cwd'])
    const tools = record['type'] === 'session_meta' && isRecord(payload) ? payload['dynamic_tools'] : undefined
    this.#walk(record, CONTENT_KEY, Array.isArray(tools) ? new Set<unknown>(tools) : undefined)
  }

  /** The text of a line, or of a whole JSON file, that no parser accepted. */
  refused(text: string): void {
    if (!NAMES_A_FOLDER.test(text)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.#unread = true
      return
    }
    this.#walk(parsed)
  }

  folders(): NamedFolders {
    return { cwds: [...this.#cwds], unread: this.#unread }
  }

  #walk(value: unknown, skip?: RegExp, tools?: ReadonlySet<unknown>): void {
    // A stack, not recursion: a line can nest deeper than the call stack.
    const left: unknown[] = [value]
    while (left.length > 0) {
      const next = left.pop()
      if (Array.isArray(next)) for (const item of next) left.push(item)
      else if (isRecord(next)) {
        for (const [key, held] of Object.entries(next)) {
          if (key === 'input_schema' && tools?.has(next) === true) continue
          if (FOLDER_KEY.test(key)) this.#take(held)
          if (typeof held === 'object' && held !== null && skip?.test(key) !== true) left.push(held)
        }
      }
    }
  }

  #take(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) this.#one(item)
    } else this.#one(value)
  }

  #one(value: unknown): void {
    if (value === undefined || value === null || value === '') return
    if (typeof value !== 'string') this.#unread = true
    else if (isAbsolutePath(value)) this.#cwds.add(absPath(value))
    else {
      // Codex writes some folders as URIs.
      const path = pathOfFileUri(value)
      if (path === null) this.#unread = true
      else this.#cwds.add(path)
    }
  }
}

/** The folders of a small JSON file, such as a sub-agent's meta file. */
export function foldersOfText(text: string): NamedFolders {
  const tally = new FolderTally()
  tally.refused(text)
  return tally.folders()
}
