/**
 * Turns parsed Claude Code events (`events/claude.ts`) into the calls of a
 * `RunSink` (`run-assembler.ts`), and reads what a step shows from its tool
 * input.
 *
 * Written new. Pure: no Node built-ins, no clock reads.
 */

import type { ClaudeLogEvent } from '../events/claude.js'
import { isRecord } from '../head.js'
import type { AbsPath, SessionId } from '../primitives.js'
import { absPath, isAbsolutePath, sessionId } from '../primitives.js'
import { isClaudeTypedTurnEvent, toolCategoryOf } from '../step-rules.js'
import type { DiffStats, ToolCategory } from '../types/step.js'
import { claudeDiffText } from './diff-text.js'
import type { RunSink, SessionState, StepFacts } from './run-assembler.js'

const SUMMARY_CHARS = 160

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS - 1)}…` : flat
}

const textAt = (input: Readonly<Record<string, unknown>>, key: string): string | null => {
  const v = input[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

const lineCount = (text: string | null): number => (text === null || text.length === 0 ? 0 : text.split('\n').length)

const baseName = (path: string): string => {
  const parts = path.split(/[\\/]/).filter((p) => p.length > 0)
  return parts[parts.length - 1] ?? path
}

function filesOf(input: Readonly<Record<string, unknown>>): readonly AbsPath[] {
  const files: AbsPath[] = []
  for (const key of ['file_path', 'notebook_path']) {
    const value = textAt(input, key)
    if (value !== null && isAbsolutePath(value)) files.push(absPath(value))
  }
  return files
}

function diffOf(rawToolName: string, input: Readonly<Record<string, unknown>>): DiffStats {
  if (rawToolName === 'Edit') {
    return { added: lineCount(textAt(input, 'new_string')), removed: lineCount(textAt(input, 'old_string')) }
  }
  if (rawToolName === 'MultiEdit') {
    let added = 0
    let removed = 0
    const edits: unknown = input['edits']
    if (Array.isArray(edits)) {
      for (const edit of edits) {
        if (!isRecord(edit)) continue
        added += lineCount(textAt(edit, 'new_string'))
        removed += lineCount(textAt(edit, 'old_string'))
      }
    }
    return { added, removed }
  }
  if (rawToolName === 'Write') return { added: lineCount(textAt(input, 'content')), removed: 0 }
  if (rawToolName === 'NotebookEdit') return { added: lineCount(textAt(input, 'new_source')), removed: 0 }
  return { added: 0, removed: 0 }
}

/** What a Claude Code tool call shows, read from its input alone. */
export function claudeStepFacts(
  rawToolName: string,
  category: ToolCategory,
  input: Readonly<Record<string, unknown>>,
): StepFacts {
  const files = filesOf(input)
  const file = files[0] === undefined ? null : baseName(files[0])
  const none = { command: null, diffStats: null, queryOrUrl: null, background: false }

  switch (category) {
    case 'Read': {
      const target = file ?? textAt(input, 'pattern') ?? textAt(input, 'path') ?? ''
      return { ...none, summary: oneLine(`${rawToolName.toLowerCase()} ${target}`), filesTouched: files }
    }
    case 'Command': {
      const command = textAt(input, 'command') ?? ''
      return { ...none, summary: oneLine(command.split('\n')[0] ?? command), filesTouched: files, command }
    }
    case 'Edit': {
      const verb = rawToolName === 'Write' ? 'write' : 'edit'
      return {
        ...none,
        summary: oneLine(`${verb} ${file ?? ''}`),
        filesTouched: files,
        diffStats: diffOf(rawToolName, input),
      }
    }
    case 'Web': {
      const query = textAt(input, 'query')
      const url = textAt(input, 'url')
      const summary = query !== null ? `search ${query}` : `fetch ${url ?? ''}`
      return { ...none, summary: oneLine(summary), filesTouched: files, queryOrUrl: query ?? url }
    }
    case 'Agent': {
      const kind = textAt(input, 'subagent_type') ?? 'agent'
      const what = textAt(input, 'description')
      return {
        ...none,
        summary: oneLine(what === null ? `start ${kind}` : `start ${kind}: ${what}`),
        filesTouched: files,
        background: input['run_in_background'] === true,
      }
    }
    case 'Other':
      return { ...none, summary: oneLine(rawToolName), filesTouched: files }
  }
}

const agentSessionOf = (agentId: string | null): SessionId | null => {
  if (agentId?.trim() !== agentId || agentId.length === 0) return null
  return sessionId(agentId.startsWith('agent-') ? agentId : `agent-${agentId}`)
}

/**
 * Feeds one Claude Code event of `session` into `sink`.
 *
 * - Every timestamp widens the session's span.
 * - An assistant record adds its usage (except `<synthetic>` rows)
 *   and one tool call per `tool_use` block, keyed by the block's id.
 * - A `user` record ends the tool calls its `tool_result` blocks name, and on
 *   the root's main stream it may be a typed turn.
 * - The main stream is the root file's records that are not sidechains; a
 *   sub-agent file is never main stream.
 */
export function feedClaudeEvent(sink: RunSink, session: SessionState, event: ClaudeLogEvent): void {
  const at = event.timestamp
  if (at !== null) sink.clock(session, at)
  if (session.cwd === null && event.cwd !== null) session.cwd = event.cwd
  if (session.entrypoint === null && event.entrypoint !== null) session.entrypoint = event.entrypoint
  const main = session.isRoot && !event.isSidechain

  switch (event.kind) {
    case 'assistant': {
      if (main && at !== null) sink.mainActivity(at)
      if (event.isApiErrorMessage) {
        // The words of the message are never read: an error with no kind leaves the question open.
        if (event.apiErrorKind === null) sink.limitHit(session, at, null)
        else if (event.apiErrorKind === 'rate_limit') sink.limitHit(session, at, 'rate_limit')
      }
      if (event.isSynthetic) {
        session.syntheticRows += 1
        return
      }
      if (event.assistantRecord !== null) sink.apiCall(session, event.assistantRecord, at)
      const apiCallId =
        event.assistantRecord?.callId ??
        event.messageId ??
        event.requestId ??
        event.uuid ??
        `${session.id}:${String(at ?? 0)}`
      for (const [i, block] of event.content.entries()) {
        if (block.kind === 'text') {
          if (main) sink.mainText(block.text)
        } else if (block.kind === 'tool_use' && at !== null) {
          const category = toolCategoryOf('claude_code', block.name)
          sink.toolCall(session, {
            callId: block.id ?? `${apiCallId}:${String(i)}`,
            apiCallId,
            rawToolName: block.name,
            category,
            at,
            main,
            facts: claudeStepFacts(block.name, category, block.input),
            ...(sink.wantsDiff === true && category === 'Edit' ? { diffText: claudeDiffText(block.name, block.input) } : {}),
          })
        }
      }
      return
    }
    case 'user': {
      if (at === null) return
      const results = event.blocks.filter((b) => b.kind === 'tool_result')
      for (const block of results) {
        if (block.toolUseId === null) continue
        sink.toolResult(session, {
          callId: block.toolUseId,
          at,
          isError: block.isError,
          output: block.contentText,
          agentId: results.length === 1 ? agentSessionOf(event.toolUseResultAgentId) : null,
        })
      }
      if (main && results.length > 0) sink.mainActivity(at)
      if (main && isClaudeTypedTurnEvent(event) && event.text !== null) {
        sink.typedTurn(session, event.uuid ?? `${session.id}:turn:${String(at)}`, at, event.text)
      }
      return
    }
    case 'system':
      if (event.subtype === 'compact_boundary') session.compactCount += 1
      return
    case 'other':
      return
  }
}
