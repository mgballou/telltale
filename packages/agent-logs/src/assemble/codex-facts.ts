/**
 * What a Codex tool call shows, read from its arguments alone.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import { isRecord } from '../head.js'
import type { AbsPath } from '../primitives.js'
import { absPath, isAbsolutePath, joinPath } from '../primitives.js'
import type { DiffStats, ToolCategory } from '../types/step.js'
import type { StepFacts } from './run-assembler.js'

const SUMMARY_CHARS = 160

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS - 1)}…` : flat
}

const firstLine = (text: string): string => text.trimStart().split('\n')[0] ?? ''

export type Args = Readonly<Record<string, unknown>>

/** A call's arguments as a record: JSON text is parsed, other text becomes `{ input }`. */
export function argsOf(raw: string | Args | null): Args {
  if (raw === null) return {}
  if (typeof raw !== 'string') return raw
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) return parsed
  } catch {
    /* free text, as `exec` and `apply_patch` take */
  }
  return { input: raw }
}

export const textAt = (args: Args, key: string): string | null => {
  const v = args[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** `cmd` or `command` as one line, whether a string or an argv list. */
function commandOf(args: Args): string | null {
  for (const key of ['cmd', 'command', 'input']) {
    const v = args[key]
    if (typeof v === 'string' && v.length > 0) return v
    if (Array.isArray(v) && v.every((p) => typeof p === 'string')) return v.join(' ')
  }
  return null
}

const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/

/** The files and line counts of an `apply_patch` body. */
function patchOf(patch: string, cwd: AbsPath | null): { readonly files: AbsPath[]; readonly diff: DiffStats } {
  const files: AbsPath[] = []
  let added = 0
  let removed = 0
  for (const line of patch.split('\n')) {
    const file = PATCH_FILE.exec(line)?.[1]?.trim()
    if (file !== undefined) {
      if (isAbsolutePath(file)) files.push(absPath(file))
      else if (cwd !== null) files.push(joinPath(cwd, file))
    } else if (line.startsWith('+') && !line.startsWith('+++')) added += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
  }
  return { files, diff: { added, removed } }
}

function pathsOf(args: Args, cwd: AbsPath | null): readonly AbsPath[] {
  const found: AbsPath[] = []
  for (const key of ['path', 'file_path']) {
    const v = textAt(args, key)
    if (v === null) continue
    if (isAbsolutePath(v)) found.push(absPath(v))
    else if (cwd !== null) found.push(joinPath(cwd, v))
  }
  return found
}

const baseName = (path: string): string => path.split(/[\\/]/).filter((p) => p.length > 0).at(-1) ?? path

/** What a Codex tool call shows, read from its arguments alone. */
export function codexStepFacts(
  rawToolName: string,
  category: ToolCategory,
  args: Args,
  cwd: AbsPath | null,
): StepFacts {
  const none = { command: null, diffStats: null, queryOrUrl: null, background: false }
  switch (category) {
    case 'Command': {
      if (rawToolName === 'write_stdin') {
        // Not a command of its own: it types into one already running, or waits for its output.
        const typed = textAt(args, 'chars')
        return { ...none, summary: oneLine(typed === null ? 'wait for a running command' : `type ${typed}`), filesTouched: [], command: typed ?? '' }
      }
      const command = commandOf(args) ?? ''
      return { ...none, summary: oneLine(firstLine(command)), filesTouched: [], command }
    }
    case 'Edit': {
      const patch = textAt(args, 'input') ?? textAt(args, 'patch')
      if (patch !== null) {
        const { files, diff } = patchOf(patch, cwd)
        const names = files.map(baseName).join(', ')
        return { ...none, summary: oneLine(`edit ${names}`), filesTouched: files, diffStats: diff }
      }
      const files = pathsOf(args, cwd)
      return {
        ...none,
        summary: oneLine(`edit ${files.map(baseName).join(', ')}`),
        filesTouched: files,
        diffStats: { added: 0, removed: 0 },
      }
    }
    case 'Read': {
      const files = pathsOf(args, cwd)
      const target = files[0] === undefined ? (textAt(args, 'pattern') ?? '') : baseName(files[0])
      return { ...none, summary: oneLine(`${rawToolName} ${target}`), filesTouched: files }
    }
    case 'Web': {
      const asked: unknown = args['search_query']
      const first: unknown = Array.isArray(asked) ? asked[0] : null
      const query = textAt(args, 'query') ?? textAt(args, 'url') ?? (isRecord(first) ? textAt(first, 'q') : null)
      return { ...none, summary: oneLine(query === null ? 'web search' : `search ${query}`), filesTouched: [], queryOrUrl: query }
    }
    case 'Agent': {
      const kind = textAt(args, 'agent_type') ?? 'agent'
      const task = textAt(args, 'task_name')
      return {
        ...none,
        summary: oneLine(task === null ? `start ${kind}` : `start ${kind}: ${task}`),
        filesTouched: [],
        /* spawn_agent returns at once; the parent waits later with `wait_agent` */
        background: true,
      }
    }
    case 'Other':
      return { ...none, summary: oneLine(rawToolName), filesTouched: [] }
  }
}
