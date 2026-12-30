/**
 * Pure step-model rules.
 *
 * Ported from:
 * - `wickmere/scripts/handoff.py:1010–1031` (`claude_human_prompt`)
 * - `wickmere/scripts/repetition.py:78–105` (`NOT_TYPED` wrappers)
 * - `wickmere/scripts/transcripts.py:126–128,164–171,218–223` (`CODEX_INJECTED` prefixes)
 * - `wickmere/scripts/wickmere_cost.py:456–476` and `wickmere/scripts/vocab.py:163–179` (worktree folding)
 *
 * Pure: no Node built-ins, no disk I/O, no clock reads, no randomness.
 */

import { InvalidQuantity } from './errors.js'
import { isRecord } from './head.js'
import type { TokenSums } from './pricing.js'
import { stripModelSuffixes } from './pricing.js'
import type { AbsPath, Duration } from './primitives.js'
import { absPath, duration, hours, mins } from './primitives.js'
import type { RunnerKind } from './runner.js'
import type { ToolCategory } from './types/step.js'

/* ---------------------------------------------------------- tool category -- */

const CLAUDE_TOOLS: ReadonlyMap<string, ToolCategory> = new Map([
  ['Read', 'Read'],
  ['LS', 'Read'],
  ['Glob', 'Read'],
  ['Grep', 'Read'],
  ['ViewImage', 'Read'],
  ['Bash', 'Command'],
  ['Edit', 'Edit'],
  ['MultiEdit', 'Edit'],
  ['Write', 'Edit'],
  ['NotebookEdit', 'Edit'],
  ['WebSearch', 'Web'],
  ['WebFetch', 'Web'],
  ['Agent', 'Agent'],
  ['Task', 'Agent'],
])

const CODEX_TOOLS: ReadonlyMap<string, ToolCategory> = new Map([
  ['read_file', 'Read'],
  ['list_dir', 'Read'],
  ['grep_files', 'Read'],
  ['view_image', 'Read'],
  ['exec_command', 'Command'],
  ['write_stdin', 'Command'],
  ['shell', 'Command'],
  ['exec', 'Command'],
  ['apply_patch', 'Edit'],
  ['write_file', 'Edit'],
  ['edit_file', 'Edit'],
  ['web_search_call', 'Web'],
  ['web_search', 'Web'],
  ['web_fetch', 'Web'],
  ['web__run', 'Web'],
  ['spawn_agent', 'Agent'],
])

const AGY_TOOLS: ReadonlyMap<string, ToolCategory> = new Map([
  ['read_file', 'Read'],
  ['run_command', 'Command'],
  ['edit_file', 'Edit'],
  ['write_file', 'Edit'],
  ['search_web', 'Web'],
  ['invoke_subagent', 'Agent'],
])

const TOOL_TABLES: Readonly<Record<RunnerKind, ReadonlyMap<string, ToolCategory>>> = {
  claude_code: CLAUDE_TOOLS,
  codex: CODEX_TOOLS,
  agy: AGY_TOOLS,
}

/** Map a raw tool name for `runner` to its normalized UI category. */
export function toolCategoryOf(runner: RunnerKind, rawToolName: string): ToolCategory {
  return TOOL_TABLES[runner].get(rawToolName) ?? 'Other'
}

/* ----------------------------------------------------------- typed turns -- */

/** Harness wrappers in the first 400 chars of a Claude `user` message. */
const CLAUDE_NOT_TYPED: readonly string[] = [
  '<task-notification>',
  '<system-reminder>',
  '<command-name>',
  '<command-message>',
  '<local-command',
  '<bash-stdout>',
  '<user-prompt-submit-hook>',
  'This session is being continued',
  'Base directory for this skill:',
  'Caveat:',
  '[Request interrupted',
]

/** System-injected context prefixes in Codex `user` messages. */
const CODEX_INJECTED: readonly string[] = [
  '<environment_context',
  '# AGENTS.md',
  '<user_instructions',
  '<permissions',
  '<recommended_plugins',
  '# Context from my IDE',
]

const HEAD_WINDOW = 400

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    const blockType = block['type']
    const text = block['text']
    if ((blockType === 'text' || blockType === 'input_text') && typeof text === 'string') {
      parts.push(text)
    }
  }
  return parts.join('\n')
}

function isClaudeTypedTurn(entry: Readonly<Record<string, unknown>>): boolean {
  if (entry['type'] !== 'user') return false
  if (entry['isSidechain'] === true || entry['isMeta'] === true || entry['isCompactSummary'] === true) {
    return false
  }
  const origin = entry['origin']
  if (isRecord(origin)) {
    const kind = origin['kind']
    if (kind !== undefined && kind !== null && kind !== 'human') return false
  }
  if (entry['promptSource'] === 'system') return false

  const message = entry['message']
  const content = isRecord(message) ? message['content'] : entry['content']
  return isTypedClaudeText(extractTextContent(content))
}

function isTypedClaudeText(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  const head = trimmed.slice(0, HEAD_WINDOW)
  return !CLAUDE_NOT_TYPED.some((marker) => head.includes(marker))
}

/** The fields of a parsed Claude `user` event (`events/claude.ts`) that decide a typed turn. */
export interface ClaudeUserTurnFields {
  readonly isSidechain: boolean
  readonly isMeta: boolean
  readonly isCompactSummary: boolean
  readonly originKind: string | null
  readonly promptSource: string | null
  readonly isToolResultOnly: boolean
  readonly text: string | null
}

/** `isTypedTurn` for a Claude `user` event already parsed by `parseClaudeLine`. */
export function isClaudeTypedTurnEvent(event: ClaudeUserTurnFields): boolean {
  if (event.isSidechain || event.isMeta || event.isCompactSummary || event.isToolResultOnly) return false
  if (event.originKind !== null && event.originKind !== 'human') return false
  if (event.promptSource === 'system') return false
  return event.text !== null && isTypedClaudeText(event.text)
}

function isCodexTypedTurn(entry: Readonly<Record<string, unknown>>): boolean {
  if (entry['type'] !== 'response_item') return false
  const payload = entry['payload']
  if (!isRecord(payload)) return false
  if (payload['type'] !== 'message' || payload['role'] !== 'user') return false

  return isCodexTypedText(extractTextContent(payload['content']))
}

/** `isTypedTurn` for the text of a parsed Codex `user` message. */
export function isCodexTypedText(text: string | null): boolean {
  const trimmed = text?.trim() ?? ''
  if (trimmed.length === 0) return false
  return !CODEX_INJECTED.some((prefix) => trimmed.startsWith(prefix))
}

function isAgyTypedTurn(entry: Readonly<Record<string, unknown>>): boolean {
  if (entry['type'] !== 'USER_INPUT' || entry['source'] !== 'USER_EXPLICIT') return false
  const content = entry['content']
  return typeof content === 'string' && content.trim().length > 0
}

/** True when `event` is a prompt typed by a person rather than a tool result or harness wrapper. */
export function isTypedTurn(runner: RunnerKind, event: unknown): boolean {
  if (!isRecord(event)) return false
  switch (runner) {
    case 'claude_code':
      return isClaudeTypedTurn(event)
    case 'codex':
      return isCodexTypedTurn(event)
    case 'agy':
      return isAgyTypedTurn(event)
  }
}

/* ------------------------------------------------------- token splitting -- */

function checkWholeCount(value: number, what: string): void {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite(what, value)
  if (!Number.isInteger(value)) throw InvalidQuantity.notInteger(what, value)
  if (value < 0) throw InvalidQuantity.negative(what, value)
}

function shareColumn(total: number, count: number, index: number): number {
  const base = Math.floor(total / count)
  return index < total % count ? base + 1 : base
}

/**
 * Partition one API call's deduplicated five-column token usage across its `toolCalls`
 * steps using equal integer split.
 *
 * The returned array always has length `toolCalls`, and every column sums back
 * to `usage` when `toolCalls >= 1`.
 */
export function shareCallTokens(usage: TokenSums, toolCalls: number): readonly TokenSums[] {
  checkWholeCount(toolCalls, 'Tool call count')
  checkWholeCount(usage.inputTokens, 'Input token count')
  checkWholeCount(usage.outputTokens, 'Output token count')
  checkWholeCount(usage.cacheReadTokens, 'Cache read token count')
  checkWholeCount(usage.cacheWrite5mTokens, 'Cache write 5m token count')
  checkWholeCount(usage.cacheWrite1hTokens, 'Cache write 1h token count')
  checkWholeCount(usage.cacheWriteUnknownTokens ?? 0, 'Unknown-retention cache write token count')

  if (toolCalls === 0) return []

  const shares: TokenSums[] = []
  for (let i = 0; i < toolCalls; i += 1) {
    shares.push({
      inputTokens: shareColumn(usage.inputTokens, toolCalls, i),
      outputTokens: shareColumn(usage.outputTokens, toolCalls, i),
      cacheReadTokens: shareColumn(usage.cacheReadTokens, toolCalls, i),
      cacheWrite5mTokens: shareColumn(usage.cacheWrite5mTokens, toolCalls, i),
      cacheWrite1hTokens: shareColumn(usage.cacheWrite1hTokens, toolCalls, i),
      ...((usage.cacheWriteUnknownTokens ?? 0) > 0
        ? { cacheWriteUnknownTokens: shareColumn(usage.cacheWriteUnknownTokens ?? 0, toolCalls, i) }
        : {}),
    })
  }
  return shares
}

/* -------------------------------------------------------- idle threshold -- */

const MIN_IDLE = mins(10)
const MAX_IDLE = mins(90)
const SHORT_WALL = hours(4)
const LONG_WALL = hours(48)

/**
 * Inactivity threshold `G(wall)` for collapsing idle gaps on the River axis:
 * 10 min up to 4 h, 90 min at 48 h and above,
 * linear interpolation in between.
 */
export function idleThreshold(wall: Duration): Duration {
  if (wall <= SHORT_WALL) return MIN_IDLE
  if (wall >= LONG_WALL) return MAX_IDLE
  const ratio = (wall - SHORT_WALL) / (LONG_WALL - SHORT_WALL)
  return duration(Math.round(MIN_IDLE + ratio * (MAX_IDLE - MIN_IDLE)))
}

/* ---------------------------------------------------------- model family -- */

/**
 * Normalize a model id to its unversioned base family by stripping any trailing
 * `-YYYYMMDD` date suffix and Gemini effort suffix (`-high`, etc.).
 */
export function modelFamilyOf(model: string): string {
  return stripModelSuffixes(model)
}

/* --------------------------------------------------------- project roots -- */

const WORKTREE_SEGMENT = /(?:^|[\\/])\.worktrees[\\/]([^\\/]+)(?:[\\/]|$)/

function splitParent(path: AbsPath): { readonly parent: string; readonly base: string } | null {
  const isRoot = path === '/' || /^[A-Za-z]:[\\/]$/.test(path)
  const trimmed = isRoot ? path : path.replace(/[\\/]+$/, '')
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (sepIndex < 0) return null

  const base = trimmed.slice(sepIndex + 1)
  if (base.length === 0) return null

  const rawParent = trimmed.slice(0, sepIndex)
  if (rawParent.length === 0) return { parent: '/', base }
  if (/^[A-Za-z]:$/.test(rawParent)) {
    const sep = trimmed[sepIndex] ?? '\\'
    return { parent: `${rawParent}${sep}`, base }
  }
  return { parent: rawParent, base }
}

function foldWorktreeFallback(cwd: AbsPath): AbsPath {
  const match = WORKTREE_SEGMENT.exec(cwd)
  if (match === null) return cwd
  const folder = match[1]
  if (folder === undefined) return cwd

  const dash = folder.indexOf('-')
  if (dash <= 0) return cwd

  const repo = folder.slice(0, dash)
  const idx = match.index
  const sep = cwd[idx] === '\\' ? '\\' : '/'
  const rawRoot = idx === 0 ? sep : cwd.slice(0, idx)
  const root = /^[A-Za-z]:$/.test(rawRoot) ? `${rawRoot}${sep}` : rawRoot
  const joined =
    root.endsWith('/') || root.endsWith('\\') ? `${root}${repo}` : `${root}${sep}${repo}`
  return absPath(joined)
}

/**
 * Resolve the canonical repository root for `cwd`.
 *
 * Uses `gitCommonDir` (`git -C <cwd> rev-parse --path-format=absolute --git-common-dir`)
 * when available and ending in `.git`; otherwise falls back to folding
 * `.../.worktrees/<repo>-<area>/...` to `<root>/<repo>`.
 */
export function projectRootOf(cwd: AbsPath, gitCommonDir: AbsPath | null): AbsPath {
  if (gitCommonDir !== null) {
    const parts = splitParent(gitCommonDir)
    if (parts !== null && parts.base === '.git') {
      return absPath(parts.parent)
    }
  }
  return foldWorktreeFallback(cwd)
}
