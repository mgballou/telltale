/**
 * Spend comes from the transcript, and the pane is only a fallback.
 *
 * Every Claude Code agent writes a JSONL transcript under
 * `<projects root>/<cwd slug>/<session>.jsonl`, and every assistant record in
 * it carries a full `message.usage` block against `message.model`. That is the
 * real accounting: it is per-model, it survives compaction, and it does not
 * care how wide the terminal is.
 *
 * Verified end to end on 23 August against a live pane: one assistant record,
 * `claude-opus-5`, 2 input, 4 output, 39,829 one-hour cache writes and no cache
 * reads. Priced here that is $0.3984; Claude Code's own status bar said
 * `cost $0.40`. The two sources agree to about a cent.
 *
 * This file is the pure core. It uses no Node API, so it runs in a browser and
 * typechecks under `"types": []`. The file-reading half is in
 * `node/transcript-node.ts`.
 *
 * Lifted from `helm-core/packages/harness/src/transcript.ts`,
 * with one change: the ledger keeps the largest
 * figure of each column across the records of one API call, not the first.
 */

import type { FileAccess } from './file-access.js'
import { readLines } from './file-access.js'
import type { AbsPath } from './primitives.js'
import { dollars } from './primitives.js'
import type { Priced, TokenSums } from './pricing.js'
import { NO_USAGE, plusUsage, priceUsage } from './pricing.js'

/* ----------------------------------------------------------------- paths -- */

/**
 * Claude Code's directory name for a working directory: every character that is
 * not a letter or a digit becomes a dash. Verified against a live pane:
 * `/home/dev/projects/example-app` → `-home-dev-projects-example-app`.
 */
export function slugFor(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

export const transcriptDirFor = (projectsRoot: string, cwd: string): string =>
  `${projectsRoot}/${slugFor(cwd)}`

/* --------------------------------------------------------------- records -- */

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const numberAt = (o: Readonly<Record<string, unknown>>, key: string): number => {
  const v = o[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

const stringAt = (o: Readonly<Record<string, unknown>>, key: string): string | null => {
  const v = o[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** One assistant record, reduced to what pricing needs. */
export interface AssistantRecord {
  /** The API call this record belongs to. Several records share one. */
  readonly callId: string
  readonly model: string
  readonly usage: TokenSums
}

/**
 * `null` for every line that is not an assistant record with usage on it:
 * user turns, attachments, hook output, mode records and the rest. Sidechain
 * records are **kept**: subagent turns are billed to the same session and
 * Claude Code's own figure includes them, so leaving them out would make the
 * two sources disagree for a reason that is not a bug.
 */
export function assistantRecordOf(
  parsed: Readonly<Record<string, unknown>>,
): AssistantRecord | null {
  if (parsed['type'] !== 'assistant') return null

  const message = parsed['message']
  if (!isRecord(message)) return null

  const usage = message['usage']
  if (!isRecord(usage)) return null

  const callId =
    stringAt(message, 'id') ?? stringAt(parsed, 'requestId') ?? stringAt(parsed, 'uuid')
  if (callId === null) return null

  return {
    callId,
    model: stringAt(message, 'model') ?? 'unknown',
    usage: usageOf(usage),
  }
}

export function parseAssistantRecord(line: string): AssistantRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }

  if (!isRecord(parsed)) return null
  return assistantRecordOf(parsed)
}

/**
 * The cache write columns come from `cache_creation` when the record carries a
 * TTL breakdown. Without one this assumes the cheaper five-minute entry, which
 * is the API default, and understating is the safer direction for a backstop
 * that kills runaway agents.
 */
export function usageOf(usage: Readonly<Record<string, unknown>>): TokenSums {
  const created = numberAt(usage, 'cache_creation_input_tokens')
  const breakdown = usage['cache_creation']
  const hasBreakdown = isRecord(breakdown)
  const serverTools = usage['server_tool_use']
  const searches = isRecord(serverTools) ? numberAt(serverTools, 'web_search_requests') : 0

  const oneHour = hasBreakdown ? numberAt(breakdown, 'ephemeral_1h_input_tokens') : 0
  const fiveMinute = hasBreakdown ? numberAt(breakdown, 'ephemeral_5m_input_tokens') : created

  return {
    inputTokens: numberAt(usage, 'input_tokens'),
    outputTokens: numberAt(usage, 'output_tokens'),
    cacheReadTokens: numberAt(usage, 'cache_read_input_tokens'),
    cacheWrite5mTokens: fiveMinute,
    cacheWrite1hTokens: oneHour,
    ...(usage['speed'] === 'fast' ? { fast: true } : {}),
    ...(Number.isSafeInteger(searches) && searches > 0 ? { webSearchRequests: searches } : {}),
  }
}

/** Each column's larger figure. Not a sum: the records of one call restate it. */
const maxUsage = (a: TokenSums, b: TokenSums): TokenSums => ({
  /* A cache write can be absent from one duplicate row and present in another.
   * Keep the largest measured input total while moving those tokens into exactly
   * one billing bucket. */
  inputTokens:
    Math.max(
      a.inputTokens + (a.cacheWriteUnknownTokens ?? 0),
      b.inputTokens + (b.cacheWriteUnknownTokens ?? 0),
    ) - Math.max(a.cacheWriteUnknownTokens ?? 0, b.cacheWriteUnknownTokens ?? 0),
  outputTokens: Math.max(a.outputTokens, b.outputTokens),
  cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
  cacheWrite5mTokens: Math.max(a.cacheWrite5mTokens, b.cacheWrite5mTokens),
  cacheWrite1hTokens: Math.max(a.cacheWrite1hTokens, b.cacheWrite1hTokens),
  ...(a.fast === true || b.fast === true ? { fast: true } : {}),
  ...((a.webSearchRequests ?? 0) + (b.webSearchRequests ?? 0) > 0
    ? { webSearchRequests: Math.max(a.webSearchRequests ?? 0, b.webSearchRequests ?? 0) }
    : {}),
  ...((a.cacheWriteUnknownTokens ?? 0) + (b.cacheWriteUnknownTokens ?? 0) > 0
    ? { cacheWriteUnknownTokens: Math.max(a.cacheWriteUnknownTokens ?? 0, b.cacheWriteUnknownTokens ?? 0) }
    : {}),
})

/* ---------------------------------------------------------------- ledger -- */

/**
 * Running totals for one transcript, **one entry per API call**. A call that
 * streams a thinking block, text and two tool calls writes four assistant
 * records, and summing records instead of calls overstated one measured
 * session by 82%.
 *
 * The records of one call do not always agree. A streamed call writes its
 * first record before the output is complete, so `output_tokens` grows from
 * record to record while the input and cache columns repeat. The ledger keeps,
 * per call, the largest figure of each column. The first record alone would
 * undercount the output; summing would count every column several times.
 *
 * The call is priced under the model of its first record.
 */
export class TranscriptLedger {
  readonly #calls = new Map<string, AssistantRecord>()
  #records = 0

  add(record: AssistantRecord, mergeUsage = maxUsage): void {
    this.#records += 1
    const held = this.#calls.get(record.callId)
    this.#calls.set(
      record.callId,
      held === undefined
        ? record
        : { callId: held.callId, model: held.model, usage: mergeUsage(held.usage, record.usage) },
    )
  }

  addLine(line: string): void {
    const record = parseAssistantRecord(line)
    if (record !== null) this.add(record)
  }

  /** One API call's merged record, or `undefined` when no record of it carried usage. */
  call(callId: string): AssistantRecord | undefined {
    return this.#calls.get(callId)
  }

  /** Each API call once, in the order first seen, with each column's largest figure. */
  entries(): IterableIterator<AssistantRecord> {
    return this.#calls.values()
  }

  /** Distinct API calls, and the records they were spread across. */
  get calls(): number {
    return this.#calls.size
  }

  get records(): number {
    return this.#records
  }

  /**
   * The total, or the models that are not in the table. An unpriced model makes
   * the whole figure unusable rather than partially right, because a partially
   * right cost is what a budget check would act on.
   */
  total(): Priced {
    let sum = 0
    const unpriced = new Set<string>()

    for (const { model, usage } of this.#calls.values()) {
      const priced = priceUsage(model, usage)
      if (priced.kind === 'unpriced') unpriced.add(priced.model)
      else sum += priced.dollars
    }

    if (unpriced.size > 0) return { kind: 'unpriced', model: [...unpriced].join(', ') }
    return { kind: 'priced', dollars: dollars(sum) }
  }

  /**
   * Every model's usage added together, deduplicated as `total` is. The run log
   * carries this beside the dollars because the transcript it came from is
   * deleted after thirty days; per model it would be a second pricing table.
   */
  tokens(): TokenSums {
    let sum = NO_USAGE
    for (const usage of this.#usageByModel().values()) sum = plusUsage(sum, usage)
    return sum
  }

  #usageByModel(): Map<string, TokenSums> {
    const byModel = new Map<string, TokenSums>()
    for (const call of this.#calls.values()) {
      byModel.set(call.model, plusUsage(byModel.get(call.model) ?? NO_USAGE, call.usage))
    }
    return byModel
  }
}

/* ----------------------------------------------------------------- meter -- */

/** What one poll of a transcript answered. */
export type Metered =
  | {
      readonly kind: 'priced'
      readonly dollars: number
      readonly calls: number
      readonly tokens: TokenSums
    }
  | { readonly kind: 'unavailable'; readonly why: string }

/**
 * A live figure for one transcript, read forward through `FileAccess`.
 *
 * Each read consumes only the complete lines appended since the last one, and a
 * partly-written final line is held back until the poll after it finishes.
 */
export class TranscriptMeter {
  readonly #files: FileAccess
  readonly #path: AbsPath
  readonly #ledger = new TranscriptLedger()
  #offset = 0

  constructor(files: FileAccess, path: AbsPath) {
    this.#files = files
    this.#path = path
  }

  async read(): Promise<Metered> {
    const consumed = await this.#consume()
    if (consumed !== null) return { kind: 'unavailable', why: consumed }

    const total = this.#ledger.total()
    if (total.kind === 'unpriced') {
      return { kind: 'unavailable', why: `no published rate for ${total.model}` }
    }
    return {
      kind: 'priced',
      dollars: total.dollars,
      calls: this.#ledger.calls,
      tokens: this.#ledger.tokens(),
    }
  }

  /** `null` on success; the reason otherwise. */
  async #consume(): Promise<string | null> {
    try {
      const info = await this.#files.stat(this.#path)
      if (info === null) return `transcript not found at ${this.#path}`
      if (info.isDirectory) return `transcript unreadable: ${this.#path} is a directory`
      if (info.sizeBytes <= this.#offset) return null

      for await (const chunk of readLines(this.#files, this.#path, this.#offset)) {
        for (const line of chunk.lines) this.#ledger.addLine(line)
        this.#offset = chunk.endOffset
      }
      return null
    } catch (thrown) {
      return `transcript unreadable: ${thrown instanceof Error ? thrown.message : String(thrown)}`
    }
  }
}
