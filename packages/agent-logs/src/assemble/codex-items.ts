/**
 * Reads what a Codex `item_completed` record says was done: the command and its exit, the files
 * an edit changed, the MCP tool called. Codex writes one for each action a script takes, so
 * these, and not the script's JavaScript, are the word on what ran.
 *
 * The shapes are those of Codex 0.167 to 0.179 (`protocol/src/items.rs`). A record of a message,
 * a plan or reasoning is no action, and neither is a command the person typed (`user_shell`) nor
 * a sub-agent's own end. All of these give `null`.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import { pathOfFileUri } from '../agy-head.js'
import { isRecord } from '../head.js'
import type { AbsPath, SessionId } from '../primitives.js'
import { absPath, isAbsolutePath, joinPath, sessionId } from '../primitives.js'
import { toolCategoryOf } from '../step-rules.js'
import type { ToolCategory } from '../types/step.js'
import { codexStepFacts } from './codex-facts.js'
import { changesDiffText } from './diff-text.js'
import type { StepFacts } from './run-assembler.js'

type Fields = Readonly<Record<string, unknown>>

export interface CodexAction {
  readonly id: string | null
  /** The tool as a script names it, `tools.` left out. */
  readonly tool: string
  readonly category: ToolCategory
  readonly facts: StepFacts
  readonly folder: string | null
  /** How long it ran, in milliseconds, when the record says. */
  readonly ranMs: number | null
  /** The runner says it failed, or a person declined it. A command's exit is apart, in `exitCode`. */
  readonly failed: boolean
  readonly exitCode: number | null
  readonly output: () => string | null
  readonly diffText: () => string | null
  readonly agentId: SessionId | null
}

const textAt = (from: Fields, key: string): string | null => {
  const v = from[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

const recordAt = (from: Fields, key: string): Fields => {
  const v = from[key]
  return isRecord(v) ? v : {}
}

/** Codex writes a folder as a path or, in some versions, a `file://` address. */
function pathOf(text: string | null, cwd: AbsPath | null): AbsPath | null {
  if (text === null) return null
  const fromUri = pathOfFileUri(text)
  if (fromUri !== null) return fromUri
  if (isAbsolutePath(text)) return absPath(text)
  return cwd === null ? null : joinPath(cwd, text)
}

const SHELL = /(?:^|[\\/])(?:(?:ba|z|da|k)?sh|pwsh|powershell)(?:\.exe)?$/i
const PLAIN_WORD = /^[\w@%+=:,./-]+$/

/** An argument list as one command line: the script of `bash -lc <script>`, else the words, quoted. */
function commandLine(argv: unknown): string {
  if (typeof argv === 'string') return argv
  if (!Array.isArray(argv)) return ''
  const words = argv.filter((w): w is string => typeof w === 'string')
  const script = words.at(-1) ?? ''
  if (words.length > 2 && SHELL.test(words[0] ?? '') && words.slice(1, -1).every((w) => w.startsWith('-'))) return script
  return words.map((w) => (PLAIN_WORD.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(' ')
}

function millis(duration: unknown): number | null {
  if (!isRecord(duration)) return null
  const { secs, nanos } = duration
  return typeof secs === 'number' && typeof nanos === 'number' ? Math.round(secs * 1000 + nanos / 1e6) : null
}

/** The text of a list of content parts, each on its own lines. */
export function partsText(parts: readonly unknown[]): string {
  let out = ''
  for (const part of parts) {
    if (!isRecord(part)) continue
    const text = part['text']
    const said = typeof text === 'string' ? text : `[${textAt(part, 'type') ?? 'part'}]`
    out += out.length > 0 && !out.endsWith('\n') ? `\n${said}` : said
  }
  return out
}

function resultText(result: unknown): string | null {
  if (result === null || result === undefined) return null
  if (typeof result === 'string') return result
  if (Array.isArray(result)) return partsText(result)
  if (isRecord(result) && Array.isArray(result['content'])) return partsText(result['content'])
  return JSON.stringify(result)
}

/** The first words a web search was asked for, or the page it opened. */
function webTarget(from: Fields): string | null {
  const action = recordAt(from, 'action')
  return textAt(from, 'query') ?? textAt(action, 'query') ?? textAt(action, 'url')
}

export function codexActionOf(item: unknown, cwd: AbsPath | null): CodexAction | null {
  if (!isRecord(item)) return null
  const status = textAt(item, 'status')
  const act = (tool: string, args: Fields, more: Partial<CodexAction> = {}): CodexAction => {
    const category = toolCategoryOf('codex', tool)
    return {
      id: textAt(item, 'id'),
      tool,
      category,
      facts: codexStepFacts(tool, category, args, cwd),
      folder: null,
      ranMs: millis(item['duration']),
      failed: status === 'failed' || status === 'declined',
      exitCode: null,
      output: () => null,
      diffText: () => null,
      agentId: null,
      ...more,
    }
  }

  switch (item['type'] === 'Extension' ? item['kind'] : item['type']) {
    case 'CommandExecution': {
      if (item['source'] === 'user_shell' || item['source'] === 'unified_exec_interaction') return null
      const exit = item['exit_code']
      const exitCode = typeof exit === 'number' ? exit : null
      return act('exec_command', { cmd: commandLine(item['command']) }, {
        folder: pathOf(textAt(item, 'cwd'), cwd) ?? cwd,
        failed: status === 'declined' || (status === 'failed' && exitCode === null),
        exitCode,
        output: () => textAt(item, 'aggregated_output'),
      })
    }
    case 'FileChange': {
      const declined = status === 'declined'
      const { files, diffStats, text } = changesDiffText(recordAt(item, 'changes'))
      const paths = files.map((file) => pathOf(file, cwd)).filter((file) => file !== null)
      const names = files.map((file) => file.split(/[\\/]/).at(-1) ?? file).join(', ')
      return act('apply_patch', {}, {
        facts: {
          ...codexStepFacts('apply_patch', 'Edit', {}, cwd),
          summary: `edit ${names}${declined ? ' (declined)' : ''}`.slice(0, 160),
          // A declined edit wrote nothing. A failed one may have written part of it.
          filesTouched: declined ? [] : paths,
          diffStats: declined ? { added: 0, removed: 0 } : diffStats,
        },
        output: () => [textAt(item, 'stdout'), textAt(item, 'stderr')].filter((t) => t !== null).join('\n') || null,
        diffText: text,
      })
    }
    case 'McpToolCall': {
      const result = item['result']
      const refused = isRecord(result) && (result['isError'] === true || result['is_error'] === true)
      const error = textAt(recordAt(item, 'error'), 'message')
      return act(`mcp__${textAt(item, 'server') ?? 'server'}__${textAt(item, 'tool') ?? 'tool'}`, {}, {
        failed: status === 'failed' || refused || error !== null,
        output: () => error ?? resultText(result),
      })
    }
    case 'DynamicToolCall': {
      const space = textAt(item, 'namespace')
      const tool = textAt(item, 'tool') ?? 'tool'
      const error = textAt(item, 'error')
      return act(space === null ? tool : `${space}__${tool}`, recordAt(item, 'arguments'), {
        failed: status === 'failed' || item['success'] === false || error !== null,
        output: () => error ?? resultText(item['content_items']),
      })
    }
    case 'ImageView':
      return act('view_image', { path: pathOf(textAt(item, 'path'), cwd) ?? '' })
    case 'WebSearch':
    case 'web.search':
      return act('web_search', { query: webTarget(item) }, { output: () => resultText(item['results']) })
    case 'ImageGeneration':
    case 'image_gen.generation':
      return act('image_generation', {})
    case 'clock.sleep':
      return act('sleep', {})
    case 'CollabAgentToolCall':
      return act(textAt(item, 'tool') ?? 'agent', {})
    case 'SubAgentActivity': {
      const kind = textAt(item, 'kind')
      if (kind === null || kind === 'completed') return null
      if (kind !== 'started') return act(`agent_${kind}`, {})
      const child = textAt(item, 'agent_thread_id')
      const task = textAt(item, 'agent_path')?.split('/').at(-1) ?? null
      return act('spawn_agent', { task_name: task }, { agentId: child === null ? null : sessionId(child) })
    }
    default:
      return null
  }
}

const AGENT_TOOLS = /^(?:agent_|(?:spawn|resume|close|interrupt|list|wait)_agents?$|send_(?:input|message)$|followup_task$)/
const UNLOGGED: ReadonlySet<string> = new Set(['write_stdin', 'update_plan', 'tool_search', 'request_user_input'])

export type LoggedAs = 'action' | 'agent' | 'sleep'

/**
 * Which records tell of a tool a script calls, or `null` for one the log keeps no record of,
 * such as `write_stdin` or `update_plan`. Apart, because Codex's shorter history mode records
 * sub-agents and sleeps alone.
 */
export function loggedAs(tool: string): LoggedAs | null {
  if (AGENT_TOOLS.test(tool)) return 'agent'
  if (tool === 'sleep') return 'sleep'
  return UNLOGGED.has(tool) ? null : 'action'
}
