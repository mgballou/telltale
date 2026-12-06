import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { TokenSums } from '../src/pricing.js'
import { NO_USAGE, priceUsage } from '../src/pricing.js'
import type { AssistantRecord } from '../src/transcript.js'
import {
  TranscriptLedger,
  parseAssistantRecord,
  slugFor,
  transcriptDirFor,
  usageOf,
} from '../src/transcript.js'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'transcript')

/** The lines of one scrubbed fixture file. */
const linesOf = (name: string): readonly string[] =>
  readFileSync(join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)

const ledgerOver = (lines: readonly string[]): TranscriptLedger => {
  const ledger = new TranscriptLedger()
  for (const line of lines) ledger.addLine(line)
  return ledger
}

const totalOf = (ledger: TranscriptLedger): number => {
  const total = ledger.total()
  return total.kind === 'priced' ? total.dollars : Number.NaN
}

const lineAt = (name: string, index: number): string => linesOf(name)[index] ?? ''

/** The 23 August probe pane: one assistant record, and the user turn before it. */
const PROBE = 'probe-opus-5.jsonl'
const PROBE_RECORD = lineAt(PROBE, 1)
const USER_TURN = lineAt(PROBE, 0)
const PROBE_DOLLARS = 0.3984

/** One call from a real session: text, then three tool calls, four records, one usage block. */
const FOUR_RECORDS = 'one-call-four-records.jsonl'
const ONE_CALL_FOUR_RECORDS = linesOf(FOUR_RECORDS)
const CALL_DOLLARS = 0.055829
const CALL_AS_FOUR_RECORDS = 0.223316
const CALL_WITH_CACHE_PRICED_AS_INPUT = 0.31841

const STREAMED = 'streamed-growing-output.jsonl'

const assistant = (
  callId: string,
  model: string,
  parts: Partial<TokenSums>,
): AssistantRecord => ({
  callId,
  model,
  usage: { ...NO_USAGE, ...parts },
})

describe('a working directory becomes the directory Claude Code writes into', () => {
  it('dashes every character that is not a letter or a digit', () => {
    expect(slugFor('/home/dev/projects/example-app')).toBe('-home-dev-projects-example-app')
  })

  it('dashes an equals sign in a repository name too', () => {
    expect(slugFor('/home/dev/projects/cornershop=pc')).toBe('-home-dev-projects-cornershop-pc')
  })

  it('hangs the slug off the projects root it was given', () => {
    expect(transcriptDirFor('/home/x/.claude/projects', '/tmp/w')).toBe(
      '/home/x/.claude/projects/-tmp-w',
    )
  })
})

describe('one line of a transcript, read for what pricing needs', () => {
  it('reads the call id off the message', () => {
    expect(parseAssistantRecord(PROBE_RECORD)?.callId).toBe('msg_011Cx9MvHt4kQpZr6WsNyEcB')
  })

  it('reads the model the call was billed against', () => {
    expect(parseAssistantRecord(PROBE_RECORD)?.model).toBe('claude-opus-5')
  })

  it('splits the one-hour cache writes out of the cache creation total', () => {
    expect(parseAssistantRecord(PROBE_RECORD)?.usage).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 39_829,
    })
  })

  it('assumes the cheaper five-minute entry when there is no breakdown', () => {
    expect(parseAssistantRecord(lineAt('id-fallbacks.jsonl', 2))?.usage.cacheWrite5mTokens).toBe(
      900,
    )
  })

  it('reads the usage block alone the same way', () => {
    expect(usageOf({ input_tokens: 3, cache_creation_input_tokens: 7 })).toEqual({
      inputTokens: 3,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 7,
      cacheWrite1hTokens: 0,
    })
  })

  it('falls back to the request id when the message carries none', () => {
    expect(parseAssistantRecord(lineAt('id-fallbacks.jsonl', 0))?.callId).toBe('req_1')
  })

  it('falls back to the record uuid when there is neither', () => {
    expect(parseAssistantRecord(lineAt('id-fallbacks.jsonl', 1))?.callId).toBe('u2')
  })

  it('reads nothing out of a user turn', () => {
    expect(parseAssistantRecord(USER_TURN)).toBeNull()
  })

  it('reads nothing out of an assistant record with no usage on it', () => {
    expect(
      parseAssistantRecord(
        JSON.stringify({ type: 'assistant', uuid: 'u1', message: { model: 'claude-opus-5' } }),
      ),
    ).toBeNull()
  })

  it('reads nothing out of a line that is not JSON at all', () => {
    expect(parseAssistantRecord('{"type":"assistant"')).toBeNull()
  })

  it('reads nothing out of a line that is JSON but not an object', () => {
    expect(parseAssistantRecord('[1,2]')).toBeNull()
  })
})

describe('one API call writes several records, and summing records overstates the session', () => {
  it('counts four records', () => {
    expect(ledgerOver(ONE_CALL_FOUR_RECORDS).records).toBe(4)
  })

  it('counts one API call', () => {
    expect(ledgerOver(ONE_CALL_FOUR_RECORDS).calls).toBe(1)
  })

  it('charges for that one call', () => {
    expect(totalOf(ledgerOver(ONE_CALL_FOUR_RECORDS))).toBeCloseTo(CALL_DOLLARS, 8)
  })

  it('would charge four times as much without the dedupe', () => {
    expect(CALL_AS_FOUR_RECORDS / CALL_DOLLARS).toBeCloseTo(4, 8)
  })

  it('does not charge what summing the records would', () => {
    expect(totalOf(ledgerOver(ONE_CALL_FOUR_RECORDS))).not.toBeCloseTo(CALL_AS_FOUR_RECORDS, 5)
  })

  it('keeps counting records across a dedupe so a recap can say how they spread', () => {
    const doubled = ledgerOver([...ONE_CALL_FOUR_RECORDS, ...ONE_CALL_FOUR_RECORDS])
    expect([doubled.calls, doubled.records]).toEqual([1, 8])
  })

  it('charges the same for a call read twice', () => {
    expect(totalOf(ledgerOver([...ONE_CALL_FOUR_RECORDS, ...ONE_CALL_FOUR_RECORDS]))).toBeCloseTo(
      CALL_DOLLARS,
      8,
    )
  })

  it('counts a second call separately when its id differs', () => {
    expect(ledgerOver([...ONE_CALL_FOUR_RECORDS, PROBE_RECORD]).calls).toBe(2)
  })

  it('adds the two calls together', () => {
    expect(totalOf(ledgerOver([...ONE_CALL_FOUR_RECORDS, PROBE_RECORD]))).toBeCloseTo(
      CALL_DOLLARS + PROBE_DOLLARS,
      8,
    )
  })
})

describe('records of one call that disagree keep the largest figure of each column', () => {
  const streamed = ledgerOver(linesOf(STREAMED))

  it('counts four records and one call', () => {
    expect([streamed.records, streamed.calls]).toEqual([4, 1])
  })

  it('totals the output at 120 (5, 120, 120, 90): never the first, never the sum', () => {
    expect(streamed.tokens().outputTokens).toBe(120)
  })

  it('prices that call with 120 output tokens', () => {
    const expected = priceUsage('claude-opus-5', {
      inputTokens: 2,
      outputTokens: 120,
      cacheReadTokens: 61_208,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 694,
    })
    expect(expected.kind).toBe('priced')
    expect(totalOf(streamed)).toBeCloseTo(expected.kind === 'priced' ? expected.dollars : -1, 10)
  })

  it('does not repeat the input and cache columns it also saw four times', () => {
    expect(streamed.tokens()).toEqual({
      inputTokens: 2,
      outputTokens: 120,
      cacheReadTokens: 61_208,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 694,
    })
  })

  it('takes the maximum of each column separately, even from different records', () => {
    const ledger = new TranscriptLedger()
    ledger.add(assistant('c', 'claude-opus-5', { inputTokens: 9, outputTokens: 1 }))
    ledger.add(assistant('c', 'claude-opus-5', { inputTokens: 3, outputTokens: 7, cacheReadTokens: 5 }))
    expect(ledger.tokens()).toEqual({ ...NO_USAGE, inputTokens: 9, outputTokens: 7, cacheReadTokens: 5 })
  })

  it('does not depend on the order the records arrived in', () => {
    const forward = ledgerOver(linesOf(STREAMED))
    const backward = ledgerOver([...linesOf(STREAMED)].reverse())
    expect(backward.tokens()).toEqual(forward.tokens())
  })

  it('prices the call under the model of its first record', () => {
    const ledger = new TranscriptLedger()
    ledger.add(assistant('c', 'claude-opus-5', { outputTokens: 10 }))
    ledger.add(assistant('c', 'claude-opus-9', { outputTokens: 20 }))
    const expected = priceUsage('claude-opus-5', { ...NO_USAGE, outputTokens: 20 })
    expect(ledger.total()).toEqual(expected)
  })

  it('still adds records that carry different call ids', () => {
    const ledger = new TranscriptLedger()
    ledger.add(assistant('a', 'claude-opus-5', { outputTokens: 5 }))
    ledger.add(assistant('b', 'claude-opus-5', { outputTokens: 120 }))
    expect([ledger.calls, ledger.tokens().outputTokens]).toEqual([2, 125])
  })
})

describe('a session that is mostly cache reads, priced as the provider bills it', () => {
  it('charges a tenth of input for the reads', () => {
    expect(totalOf(ledgerOver(ONE_CALL_FOUR_RECORDS.slice(0, 1)))).toBeCloseTo(CALL_DOLLARS, 8)
  })

  it('would cost nearly six times more with the reads priced as input', () => {
    expect(CALL_WITH_CACHE_PRICED_AS_INPUT / CALL_DOLLARS).toBeGreaterThan(5)
  })

  it('does not charge what pricing the reads as input would', () => {
    expect(totalOf(ledgerOver(ONE_CALL_FOUR_RECORDS.slice(0, 1)))).not.toBeCloseTo(
      CALL_WITH_CACHE_PRICED_AS_INPUT,
      4,
    )
  })

  it('prices the 23 August probe at what its pane printed', () => {
    expect(totalOf(ledgerOver([PROBE_RECORD]))).toBeCloseTo(PROBE_DOLLARS, 8)
  })

  it('totals the $0.3984 probe from the whole fixture, user turn included', () => {
    expect(totalOf(ledgerOver(linesOf(PROBE)))).toBeCloseTo(PROBE_DOLLARS, 8)
  })
})

describe('an Opus 5.5 call is priced as Opus 5.5, not as the Opus 5 its id starts with', () => {
  /* The call above, as if Opus 5.5 had answered it: 2 × $4 + 61,208 × $0.20 +
     694 × $8 + 731 × $20, per million. */
  const OPUS_5_5_CALL = JSON.stringify({
    type: 'assistant',
    uuid: 'u55',
    message: {
      id: 'msg_opus55',
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 694,
        cache_read_input_tokens: 61_208,
        output_tokens: 731,
        cache_creation: { ephemeral_1h_input_tokens: 694, ephemeral_5m_input_tokens: 0 },
      },
    },
  })
  const OPUS_5_5_DOLLARS = 0.0324216

  it('reads the model id whole', () => {
    expect(parseAssistantRecord(OPUS_5_5_CALL)?.model).toBe('claude-opus-5-5')
  })

  it('prices the call at the Opus 5.5 rates, cache reads at twenty cents a million', () => {
    expect(totalOf(ledgerOver([OPUS_5_5_CALL]))).toBeCloseTo(OPUS_5_5_DOLLARS, 8)
  })

  it('keeps each model at its own rate in a session that ran on both', () => {
    expect(totalOf(ledgerOver([...ONE_CALL_FOUR_RECORDS, OPUS_5_5_CALL]))).toBeCloseTo(
      CALL_DOLLARS + OPUS_5_5_DOLLARS,
      8,
    )
  })
})

describe('an unpriced model makes the whole figure unusable rather than partly right', () => {
  const retired = JSON.stringify({
    type: 'assistant',
    uuid: 'u1',
    message: { id: 'msg_x', model: 'claude-opus-9', usage: { input_tokens: 10 } },
  })

  it('names the model it has no rate for', () => {
    expect(ledgerOver([retired]).total()).toEqual({ kind: 'unpriced', model: 'claude-opus-9' })
  })

  it('refuses the total even when most of the session is priced', () => {
    expect(ledgerOver([...ONE_CALL_FOUR_RECORDS, retired]).total().kind).toBe('unpriced')
  })

  it('charges nothing over an empty transcript, which is a real zero', () => {
    expect(totalOf(ledgerOver([]))).toBe(0)
  })
})

/**
 * A transcript is deleted after thirty days and the run log is not, so the
 * tokens the dollars were priced from have to leave the ledger beside them.
 */
describe('the ledger hands out the token sums it priced, not only the dollars', () => {
  it('sums each column once per API call, however many records carried it', () => {
    expect(ledgerOver(ONE_CALL_FOUR_RECORDS).tokens()).toEqual({
      inputTokens: 2,
      outputTokens: 731,
      cacheReadTokens: 61_208,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 694,
    })
  })

  it('adds across the models a session used, subagents included', () => {
    expect(
      ledgerOver([PROBE_RECORD, ...linesOf('sidechain-haiku.jsonl')]).tokens(),
    ).toEqual({
      inputTokens: 12,
      outputTokens: 24,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 30,
      cacheWrite1hTokens: 39_829,
    })
  })
})
