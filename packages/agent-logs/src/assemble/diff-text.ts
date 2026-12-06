/**
 * An edit step's change as diff text, for `getStepDetail`. Read from the call's own
 * input, as each runner's `diffStats` is; built only when a step's detail is asked for, never
 * while a run is assembled, so a run's memory never holds a file's whole text.
 */

import { isRecord } from '../head.js'

type Input = Readonly<Record<string, unknown>>

const textAt = (input: Input, key: string): string | null => {
  const v = input[key]
  return typeof v === 'string' ? v : null
}

const marked = (mark: '-' | '+', text: string | null): string[] =>
  text === null || text.length === 0 ? [] : text.split('\n').map((line) => `${mark}${line}`)

const header = (file: string | null): string[] => (file === null ? [] : [`--- ${file}`, `+++ ${file}`])

const replaced = (file: string | null, removed: string | null, added: string | null): string =>
  [...header(file), ...marked('-', removed), ...marked('+', added)].join('\n')

/** A Claude Code edit's change: Edit, MultiEdit, Write or NotebookEdit; `null` for any other tool. */
export function claudeDiffText(rawToolName: string, input: Input): string | null {
  const file = textAt(input, 'file_path') ?? textAt(input, 'notebook_path')
  switch (rawToolName) {
    case 'Edit':
      return replaced(file, textAt(input, 'old_string'), textAt(input, 'new_string'))
    case 'MultiEdit': {
      const edits: unknown = input['edits']
      const parts = Array.isArray(edits)
        ? edits.filter(isRecord).map((e, i) => [`@@ edit ${String(i + 1)} @@`, ...marked('-', textAt(e, 'old_string')), ...marked('+', textAt(e, 'new_string'))].join('\n'))
        : []
      return [...header(file), ...parts].join('\n')
    }
    case 'Write':
      return replaced(file, null, textAt(input, 'content'))
    case 'NotebookEdit':
      return replaced(file, null, textAt(input, 'new_source'))
    default:
      return null
  }
}

/** A Codex edit's change: `apply_patch` carries its patch as text. */
export function codexDiffText(args: Input): string | null {
  return textAt(args, 'input') ?? textAt(args, 'patch')
}

/** An `agy` edit's change: `edit_file` or `write_file`. */
export function agyDiffText(rawToolName: string, args: Input): string | null {
  const file = textAt(args, 'Path')
  if (rawToolName === 'edit_file') return replaced(file, textAt(args, 'Target'), textAt(args, 'Replacement'))
  if (rawToolName === 'write_file') return replaced(file, null, textAt(args, 'Content'))
  return null
}
