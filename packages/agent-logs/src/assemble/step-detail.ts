/**
 * One step's output and diff, read again from its own two lines.
 *
 * A run assembled in full mode keeps 400 characters of each output, and no diff. The detail
 * pane wants more: `readStepDetail` reads the step's call line and result line by the byte
 * ranges `RunAssembler.stepSources` kept, parses each with the runner's own parser, and feeds
 * them through the runner's own adapter into a sink that keeps only this step's result output
 * and its call's diff text. It never reads the rest of the file.
 */

import type { AgyLogEvent } from '../events/agy.js'
import { parseAgyLine } from '../events/agy.js'
import { parseClaudeLine } from '../events/claude.js'
import type { CodexLogEvent } from '../events/codex.js'
import { parseCodexLine } from '../events/codex.js'
import type { FileAccess } from '../file-access.js'
import { AgyFeed } from './agy-events.js'
import { feedClaudeEvent } from './claude-events.js'
import { CodexFeed } from './codex-events.js'
import type { LineRange, RunSink, SessionState, StepSource, ToolCallInput, ToolResultInput } from './run-assembler.js'
import { newSessionState } from './run-assembler.js'

/** Each of a step's output and diff is cut to this many UTF-8 bytes. */
export const STEP_DETAIL_TEXT_BYTES = 256 * 1024

export interface StepDetailText {
  /** `null` when the step has no result line, or its result carries no text. */
  readonly output: string | null
  /** An edit's diff; `null` for a step that is not an edit. */
  readonly diff: string | null
  /** True when either was cut to `STEP_DETAIL_TEXT_BYTES`. */
  readonly cut: boolean
}

/** `text` cut to at most `max` UTF-8 bytes, never inside a character. */
export function cutToBytes(text: string, max: number): { readonly text: string; readonly cut: boolean } {
  if (text.length * 3 <= max) return { text, cut: false }
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= max) return { text, cut: false }
  let end = max
  // Step back over continuation bytes (10xxxxxx) to a character's first byte.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), cut: true }
}

const ignore = (): undefined => undefined

/** A sink that keeps the tool calls and results it is fed, and nothing else. */
class StepProbe implements RunSink {
  readonly keep = 'full' as const
  readonly wantsDiff = true
  readonly calls: ToolCallInput[] = []
  readonly results: ToolResultInput[] = []
  readonly clock = ignore
  readonly apiCall = ignore
  readonly typedTurn = ignore
  readonly mainActivity = ignore
  readonly mainText = ignore
  readonly limitHit = ignore
  readonly dropCall = ignore
  readonly toolCall = (...args: [SessionState, ToolCallInput]): void => {
    this.calls.push(args[1])
  }
  readonly toolResult = (...args: [SessionState, ToolResultInput]): void => {
    this.results.push(args[1])
  }
}

/** Feeds one line through the runner's own parser and adapter. */
function feedLine(probe: StepProbe, source: StepSource, state: SessionState, line: string, feeds: { codex: CodexFeed; agy: AgyFeed }): void {
  switch (source.runner) {
    case 'claude_code': {
      const outcome = parseClaudeLine(line, 1)
      if (outcome.kind === 'record') feedClaudeEvent(probe, state, outcome.event)
      return
    }
    case 'codex': {
      const outcome = parseCodexLine(line, 1)
      if (outcome.kind === 'record') feeds.codex.feed(probe, state, outcome.event satisfies CodexLogEvent)
      return
    }
    case 'agy': {
      const outcome = parseAgyLine(line, 1)
      if (outcome.kind === 'record') feeds.agy.feed(probe, state, outcome.event satisfies AgyLogEvent)
      return
    }
  }
}

async function lineAt(files: FileAccess, range: LineRange): Promise<string> {
  return new TextDecoder().decode(await files.readRange(range.path, range.offset, range.length))
}

/**
 * The step's full output and diff, each cut to `STEP_DETAIL_TEXT_BYTES`, or `null` when its
 * call line no longer holds its call (the file was rewritten). Throws what `files` throws.
 */
export async function readStepDetail(files: FileAccess, source: StepSource): Promise<StepDetailText | null> {
  const probe = new StepProbe()
  const state = newSessionState(source.session, source.session.head.lineage.kind !== 'sub-agent', null, null, 0)
  const feeds = { codex: new CodexFeed({ lone: true }), agy: new AgyFeed() }
  feedLine(probe, source, state, await lineAt(files, source.call), feeds)
  const call = probe.calls.find((c) => c.callId === source.callId)
  if (call === undefined) return null
  let output: string | null = null
  if (source.result !== null) {
    const before = probe.results.length
    feedLine(probe, source, state, await lineAt(files, source.result), feeds)
    const fromLine = probe.results.slice(before)
    // A line with several results (a Claude Code user record) names each; a line with one
    // result is this step's, whatever id an adapter pairing by order gave it.
    const result = fromLine.find((r) => r.callId === source.callId) ?? (fromLine.length === 1 ? fromLine[0] : undefined)
    output = result?.output ?? null
  }
  const out = output === null ? null : cutToBytes(output, STEP_DETAIL_TEXT_BYTES)
  const diffText = call.diffText ?? null
  const diff = diffText === null ? null : cutToBytes(diffText, STEP_DETAIL_TEXT_BYTES)
  return { output: out?.text ?? null, diff: diff?.text ?? null, cut: out?.cut === true || diff?.cut === true }
}
