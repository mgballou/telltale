import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { TokenSums } from '../src/pricing.js'
import {
  CACHE_READ_MULTIPLE,
  CACHE_WRITE_1H_MULTIPLE,
  CACHE_WRITE_5M_MULTIPLE,
  NO_USAGE,
  PRICES,
  PRICES_VERSION,
  plusUsage,
  priceUsage,
  priceUsageAt,
  rateFor,
} from '../src/pricing.js'
import { instant } from '../src/primitives.js'

const OPUS = 'claude-opus-5'
const OPUS_5_5 = 'claude-opus-5-5'
const SONNET_5_5 = 'claude-sonnet-5-5'
const HAIKU_5_5 = 'claude-haiku-5-5'
const LUNA = 'gpt-6-luna'
const MILLION = 1_000_000

const usage = (parts: Partial<TokenSums>): TokenSums => ({ ...NO_USAGE, ...parts })

const priceOf = (model: string, u: TokenSums): number => {
  const priced = priceUsage(model, u)
  return priced.kind === 'priced' ? priced.dollars : Number.NaN
}

/* The pane this adapter started on 23 August: one assistant record, and Claude
   Code's own status bar said `cost $0.40`. */
const MEASURED_23_AUGUST = usage({
  inputTokens: 2,
  outputTokens: 4,
  cacheWrite1hTokens: 39_829,
})

const anyUsage = fc.record({
  inputTokens: fc.nat({ max: 10_000_000 }),
  outputTokens: fc.nat({ max: 10_000_000 }),
  cacheReadTokens: fc.nat({ max: 10_000_000 }),
  cacheWrite5mTokens: fc.nat({ max: 10_000_000 }),
  cacheWrite1hTokens: fc.nat({ max: 10_000_000 }),
})

describe('the rate table is the published one, and an id it does not hold is a finding', () => {
  it('prices Sonnet 5.5 at two and ten dollars a million, not the three and fifteen helm-core carried', () => {
    expect(rateFor(SONNET_5_5)).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 })
    expect(priceOf(SONNET_5_5, usage({ inputTokens: MILLION, outputTokens: MILLION }))).toBeCloseTo(
      12,
      10,
    )
  })

  it('reads Sonnet 5.5 cache at ten cents, a twentieth of input', () => {
    expect(priceOf(SONNET_5_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.1, 10)
  })

  it('prices Haiku 5.5 at ten and fifty cents, with a one cent cache read', () => {
    expect(rateFor(HAIKU_5_5)).toMatchObject({ input: 0.1, output: 0.5, cacheRead: 0.01 })
    expect(priceOf(HAIKU_5_5, usage({ cacheReadTokens: 100_000 }))).toBeCloseTo(0.001, 10)
  })

  it('prices Opus 5 input at five dollars a million', () => {
    expect(rateFor(OPUS)?.input).toBe(5)
  })

  it('prices Opus 5 output at twenty-five', () => {
    expect(rateFor(OPUS)?.output).toBe(25)
  })

  it('reads through a date suffix the table does not list', () => {
    expect(rateFor('claude-opus-5-20260401')).toEqual(rateFor(OPUS))
  })

  it('strips -YYYYMMDD from a Claude id, so Opus 5.5 priced by its dated id is Opus 5.5', () => {
    expect(rateFor('claude-opus-5-5-20261001')).toBe(rateFor(OPUS_5_5))
    expect(priceOf('claude-opus-5-5-20261001', usage({ cacheReadTokens: MILLION }))).toBeCloseTo(
      0.2,
      10,
    )
  })

  it('strips -YYYYMMDD from Haiku 4.5, which the transcripts name with its date', () => {
    expect(rateFor('claude-haiku-4-5-20251001')).toBe(rateFor('claude-haiku-4-5'))
  })

  it('answers nothing for a model id it has never seen', () => {
    expect(rateFor('claude-opus-9')).toBeNull()
  })

  it('reports an unpriced model rather than counting it as free', () => {
    expect(priceUsage('claude-opus-9', usage({ inputTokens: MILLION }))).toEqual({
      kind: 'unpriced',
      model: 'claude-opus-9',
    })
  })

  it('leaves writes unpriced when their retention window is not recorded', () => {
    expect(
      priceUsageAt(
        'gpt-5.6-sol',
        usage({ inputTokens: MILLION, cacheWriteUnknownTokens: MILLION }),
        instant(0),
      ),
    ).toEqual({ kind: 'unpriced', model: 'gpt-5.6-sol' })
  })

  it('prices writes of unknown retention where the table charges nothing for either window', () => {
    const read = usage({ inputTokens: MILLION })
    const withWrites = { ...read, cacheWriteUnknownTokens: MILLION }
    expect(priceUsageAt('gemini-helium', withWrites, instant(0))).toEqual(priceUsageAt('gemini-helium', read, instant(0)))
    expect(priceUsage('gemini-helium', withWrites)).toEqual(priceUsage('gemini-helium', read))
    expect(priceUsage('gemini-helium', withWrites).kind).toBe('priced')
    expect(priceUsage('gpt-9-sol', withWrites)).toEqual({ kind: 'unpriced', model: 'gpt-9-sol' })
  })

  it.each([
    'gemini-4-hydrogen-tiered-high',
    'codex-auto-review',
    'glm-5.3',
  ])('leaves %s unpriced when no public rate maps to the exact model id', (model) => {
    expect(priceUsage(model, usage({ inputTokens: MILLION }))).toEqual({ kind: 'unpriced', model })
  })

  it('prices Claude Fable 5.2 input, output and both cache write durations at its published rates', () => {
    expect(rateFor('claude-fable-5-2')).toMatchObject({
      input: 8,
      output: 40,
      cacheRead: 0.2,
      cacheWrite5m: 10,
      cacheWrite1h: 16,
      asOf: '2026-12-11',
    })
    expect(
      priceOf(
        'claude-fable-5-2',
        usage({
          inputTokens: MILLION,
          outputTokens: MILLION,
          cacheReadTokens: MILLION,
          cacheWrite5mTokens: MILLION,
          cacheWrite1hTokens: MILLION,
        }),
      ),
    ).toBeCloseTo(74.2, 10)
  })

  it('prices GPT-5.6 Sol at the standard published rate including cached reads and writes', () => {
    expect(rateFor('gpt-5.6-sol')).toMatchObject({
      input: 5,
      output: 30,
      cacheRead: 0.5,
      cacheWrite5m: 6.25,
      cacheWrite1h: 12.5,
      asOf: '2026-12-28',
    })
    expect(
      priceOf(
        'gpt-5.6-sol',
        usage({
          inputTokens: 10_000,
          outputTokens: 10_000,
          cacheReadTokens: 10_000,
          cacheWrite5mTokens: 10_000,
          cacheWrite1hTokens: 10_000,
        }),
      ),
    ).toBeCloseTo(0.5425, 10)
  })

  it('prices Gemini 4 Carbon at the current rate for a dated call, including its cache read', () => {
    expect(rateFor('gemini-4-carbon-high')).toMatchObject({
      input: 2,
      output: 10,
      cacheRead: 0.1,
      changes: [
        { from: '2026-12-01', input: 4, output: 20, cacheRead: 0.2 },
        { from: '2027-01-12', cacheWrite5m: 5, cacheWrite1h: 5 },
      ],
    })
    const priced = priceUsageAt(
      'gemini-4-carbon-high',
      usage({ inputTokens: MILLION, outputTokens: MILLION, cacheReadTokens: MILLION }),
      instant(Date.parse('2026-12-11T12:00:00Z')),
    )
    expect(priced.kind === 'priced' ? priced.dollars : Number.NaN).toBeCloseTo(24.2, 10)
  })
})

describe('every row says when and where its rate was read', () => {
  it('stamps the table with the date the rates were checked', () => {
    expect(PRICES_VERSION).toBe('2026-12-28')
  })

  it('gives every row an ISO asOf no later than the table date, and a source', () => {
    for (const [model, rate] of Object.entries(PRICES)) {
      expect(rate.asOf, model).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(rate.asOf <= PRICES_VERSION, model).toBe(true)
      expect(rate.source.length, model).toBeGreaterThan(0)
    }
  })

  it('dates the reconciled Claude rows by the later source', () => {
    expect(rateFor(SONNET_5_5)?.asOf).toBe('2026-11-02')
    expect(rateFor(HAIKU_5_5)?.asOf).toBe('2026-12-28')
    expect(rateFor('claude-sonnet-5')).toMatchObject({ input: 2, output: 10, asOf: '2026-09-14' })
  })
})

describe('cache tokens are not input tokens, and pricing them as input overstates a session', () => {
  it('prices a cache read at a tenth of input', () => {
    expect(CACHE_READ_MULTIPLE).toBe(0.1)
  })

  it('charges fifty cents for a million cache reads on Opus 5', () => {
    expect(priceOf(OPUS, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.5, 10)
  })

  it('would charge five dollars for the same million read as input', () => {
    expect(priceOf(OPUS, usage({ inputTokens: MILLION }))).toBeCloseTo(5, 10)
  })

  it('is ten times cheaper than the mistake', () => {
    expect(
      priceOf(OPUS, usage({ inputTokens: MILLION })) /
        priceOf(OPUS, usage({ cacheReadTokens: MILLION })),
    ).toBeCloseTo(10, 10)
  })

  it('prices a five-minute cache write at one and a quarter times input', () => {
    expect(CACHE_WRITE_5M_MULTIPLE).toBe(1.25)
  })

  it('charges six dollars twenty-five for a million five-minute writes', () => {
    expect(priceOf(OPUS, usage({ cacheWrite5mTokens: MILLION }))).toBeCloseTo(6.25, 10)
  })

  it('prices a one-hour cache write at twice input', () => {
    expect(CACHE_WRITE_1H_MULTIPLE).toBe(2)
  })

  it('charges ten dollars for a million one-hour writes, which is what Claude Code makes', () => {
    expect(priceOf(OPUS, usage({ cacheWrite1hTokens: MILLION }))).toBeCloseTo(10, 10)
  })
})

/* The formula every row was priced by before a row could state its own cache
   columns, written out again so that a change to it shows up here. */
const byTheMultiples = (model: string, u: TokenSums): number => {
  const rate = PRICES[model]
  if (rate === undefined) return Number.NaN
  return (
    (u.inputTokens * rate.input +
      u.cacheReadTokens * rate.input * 0.1 +
      u.cacheWrite5mTokens * rate.input * 1.25 +
      u.cacheWrite1hTokens * rate.input * 2 +
      u.outputTokens * rate.output) /
    MILLION
  )
}

const statesItsOwnCache = (model: string): boolean => {
  const rate = PRICES[model]
  return (
    rate !== undefined &&
    (rate.cacheRead !== undefined ||
      rate.cacheWrite5m !== undefined ||
      rate.cacheWrite1h !== undefined)
  )
}

describe('Opus 5.5 reads its cache at a twentieth of input, and the multiple would double it', () => {
  it('prices Opus 5.5 input at four dollars a million and output at twenty', () => {
    expect(rateFor(OPUS_5_5)).toMatchObject({ input: 4, output: 20 })
  })

  it('charges twenty cents for a million cache reads, not the forty the multiple gives', () => {
    expect(priceOf(OPUS_5_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.2, 10)
    expect(rateFor(OPUS_5_5)?.cacheRead).toBe(0.2)
  })

  it('would have charged forty cents with a tenth of input, which is the trap', () => {
    expect(byTheMultiples(OPUS_5_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.4, 10)
  })

  it('still charges five dollars for a million five-minute writes', () => {
    expect(priceOf(OPUS_5_5, usage({ cacheWrite5mTokens: MILLION }))).toBeCloseTo(5, 10)
  })

  it('still charges eight dollars for a million one-hour writes', () => {
    expect(priceOf(OPUS_5_5, usage({ cacheWrite1hTokens: MILLION }))).toBeCloseTo(8, 10)
  })

  it('is not read as Opus 5, with or without a date suffix', () => {
    expect(rateFor(OPUS_5_5)).not.toEqual(rateFor(OPUS))
    expect(rateFor('claude-opus-5-5-20260922')).toEqual(rateFor(OPUS_5_5))
  })

  it('states its own cache read on exactly these Claude rows', () => {
    expect(
      Object.entries(PRICES)
        .filter(([model, rate]) => model.startsWith('claude-') && rate.cacheRead !== undefined)
        .map(([model]) => model)
        .sort(),
    ).toEqual(['claude-fable-5-1', 'claude-fable-5-2', 'claude-haiku-5-5', OPUS_5_5, 'claude-opus-5-6', SONNET_5_5, 'claude-sonnet-5-6'])
  })

  it('leaves every row that states no cache column priced exactly as the multiples priced it', () => {
    const others = Object.keys(PRICES).filter((model) => !statesItsOwnCache(model))
    expect(others.length).toBeGreaterThan(0)
    fc.assert(
      fc.property(anyUsage, (u) =>
        others.every((model) => priceOf(model, u) === byTheMultiples(model, u)),
      ),
    )
  })

  it('adds over any two usage blocks, like every other row', () => {
    fc.assert(
      fc.property(anyUsage, anyUsage, (a, b) => {
        const together = priceOf(OPUS_5_5, plusUsage(a, b))
        const apart = priceOf(OPUS_5_5, a) + priceOf(OPUS_5_5, b)
        return Math.abs(together - apart) < 1e-9
      }),
    )
  })
})

describe('Codex Standard rates', () => {
  const codexModels = Object.keys(PRICES).filter((model) => model.startsWith('gpt-'))

  it('prices gpt-6-luna at ten cents in, a cent cached, fifty cents out, dated 28 December', () => {
    expect(rateFor(LUNA)).toMatchObject({
      input: 0.1,
      cacheRead: 0.01,
      output: 0.5,
      asOf: '2026-12-28',
    })
    expect(priceOf(LUNA, usage({ inputTokens: 100_000 }))).toBeCloseTo(0.01, 10)
    expect(priceOf(LUNA, usage({ cacheReadTokens: 100_000 }))).toBeCloseTo(0.001, 10)
    expect(priceOf(LUNA, usage({ outputTokens: MILLION }))).toBeCloseTo(0.5, 10)
  })

  it('prices gpt-6.2-sol at two dollars in, ten cents cached, ten out', () => {
    expect(rateFor('gpt-6.2-sol')).toMatchObject({ input: 2, cacheRead: 0.1, output: 10 })
  })

  it('prices gpt-6.1-sol cached input at ten cents', () => {
    expect(rateFor('gpt-6.1-sol')).toMatchObject({ input: 2, cacheRead: 0.1, output: 10 })
  })

  it('states all cache columns on every Codex row, each dated and sourced', () => {
    const codexRows = codexModels.filter((model) => model !== 'gpt-5.6-sol')
    expect(codexRows.length).toBeGreaterThanOrEqual(8)
    for (const model of codexRows) {
      const rate = PRICES[model]
      expect(rate?.cacheRead, model).toBeTypeOf('number')
      expect(rate?.cacheWrite5m, model).toBeGreaterThan(0)
      expect(rate?.cacheWrite1h, model).toBeGreaterThan(0)
      expect(rate?.asOf, model).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(rate?.source.length, model).toBeGreaterThan(0)
    }
  })

  it('never prices cached input above uncached input', () => {
    for (const model of codexModels) {
      const rate = PRICES[model]
      expect(rate?.cacheRead ?? Number.POSITIVE_INFINITY, model).toBeLessThanOrEqual(
        rate?.input ?? 0,
      )
    }
  })

  it('reads through a date suffix on a Codex id, like a Claude one', () => {
    expect(rateFor('gpt-6-luna-20261121')).toBe(rateFor(LUNA))
  })

  it('prices Luna long input, cache reads, writes and output', () => {
    expect(priceOf(LUNA, usage({
      inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 100_000,
      cacheWrite5mTokens: 100_000, cacheWrite1hTokens: 100_000,
    }))).toBeCloseTo(0.172, 12)
  })
})

describe('the 23 August measurement, checked against the figure Claude Code printed', () => {
  it('prices that one call at $0.3984', () => {
    expect(priceOf(OPUS, MEASURED_23_AUGUST)).toBeCloseTo(0.3984, 10)
  })

  it('agrees with the pane cost $0.40 to within a cent', () => {
    expect(Math.abs(priceOf(OPUS, MEASURED_23_AUGUST) - 0.40)).toBeLessThan(0.01)
  })

  it('would read as $0.199255 if one-hour writes were priced as input', () => {
    expect(priceOf(OPUS, usage({ inputTokens: 2 + 39_829, outputTokens: 4 }))).toBeCloseTo(
      0.199255,
      10,
    )
  })
})

describe('a price is a sum over the columns, and the columns do not interfere', () => {
  it('charges nothing for no tokens at all', () => {
    expect(priceOf(OPUS, NO_USAGE)).toBe(0)
  })

  it('adds over any two usage blocks', () => {
    fc.assert(
      fc.property(anyUsage, anyUsage, (a, b) => {
        const together = priceOf(OPUS, plusUsage(a, b))
        const apart = priceOf(OPUS, a) + priceOf(OPUS, b)
        return Math.abs(together - apart) < 1e-9
      }),
    )
  })

  it('never prices any usage below zero, so the constructor never refuses one', () => {
    fc.assert(fc.property(anyUsage, (u) => priceOf(OPUS, u) >= 0))
  })

  it('never prices any usage below zero on any row in the table', () => {
    const models = Object.keys(PRICES)
    const dated = (model: string, u: TokenSums, ms: number): number => {
      const priced = priceUsageAt(model, u, instant(ms))
      return priced.kind === 'priced' ? priced.dollars : Number.NaN
    }
    const anyTime = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2028, 0, 1) })
    fc.assert(
      fc.property(anyUsage, anyTime, (u, ms) => models.every((model) => dated(model, u, ms) >= 0)),
    )
  })
})

describe('Gemini rates at their original effective date', () => {
  it.each([
    ['gemini-4-hydrogen', 1.5, 0.075, 7.5],
    ['gemini-4-neon', 3, 0.15, 15],
    ['gemini-4-argon', 2, 0.1, 10],
    ['gemini-3.8-flash', 0.75, 0.075, 3.75],
  ])('prices %s at its listed input, cached input and output', (model, input, cacheRead, output) => {
    expect(rateFor(model)).toMatchObject({ input, cacheRead, output })
    const all = usage({ inputTokens: MILLION, cacheReadTokens: MILLION, outputTokens: MILLION })
    const priced = priceUsageAt(model, all, instant(Date.parse('2026-11-27T12:00:00Z')))
    expect(priced.kind === 'priced' ? priced.dollars : Number.NaN).toBeCloseTo(input + cacheRead + output, 10)
  })

  it('charges nothing to write a cache, since Gemini caches implicitly', () => {
    expect(priceUsageAt('gemini-4-neon', usage({ cacheWrite5mTokens: MILLION, cacheWrite1hTokens: MILLION }), instant(Date.UTC(2026, 11, 28)))).toMatchObject({ kind: 'priced', dollars: 0 })
  })

  it.each(['minimal', 'low', 'medium', 'high', 'xhigh'])(
    'prices an agy id with the %s effort suffix as its base model',
    (effort) => {
      expect(rateFor(`gemini-3.8-flash-${effort}`)).toBe(rateFor('gemini-3.8-flash'))
      expect(rateFor(`gemini-4-neon-${effort}`)).toBe(rateFor('gemini-4-neon'))
    },
  )

  it('strips an effort suffix only from Gemini ids', () => {
    expect(rateFor('gpt-6-luna-high')).toBeNull()
  })
})

describe('a price that changes on a date is priced at the time of the call', () => {
  const at = (iso: string) => instant(Date.parse(iso))
  const oneOfEach = usage({ inputTokens: MILLION, cacheReadTokens: MILLION, outputTokens: MILLION })
  const priceAt = (model: string, iso: string): number => {
    const priced = priceUsageAt(model, oneOfEach, at(iso))
    return priced.kind === 'priced' ? priced.dollars : Number.NaN
  }

  it('prices Argon at $2 / $0.10 / $10 through 30 November', () => {
    expect(priceAt('gemini-4-argon', '2026-11-30T23:59:59Z')).toBeCloseTo(12.1, 10)
  })

  it('prices Argon at $4 / $0.20 / $20 from 1 December, UTC', () => {
    expect(priceAt('gemini-4-argon', '2026-12-01T00:00:00Z')).toBeCloseTo(24.2, 10)
    expect(priceAt('gemini-4-argon-high', '2027-03-01T12:00:00Z')).toBeCloseTo(24.2, 10)
  })

  it('prices 3.8 Flash at the introductory rate through 2026 and double from 1 January 2027', () => {
    expect(priceAt('gemini-3.8-flash-high', '2026-12-31T23:59:59Z')).toBeCloseTo(4.575, 10)
    expect(priceAt('gemini-3.8-flash-high', '2027-01-01T00:00:00Z')).toBeCloseTo(9.15, 10)
  })

  it('prices a model whose rate never changed the same with or without a time', () => {
    const u = usage({ inputTokens: MILLION, outputTokens: MILLION })
    expect(priceUsageAt(SONNET_5_5, u, at('2027-06-01T00:00:00Z'))).toEqual(priceUsage(SONNET_5_5, u))
  })

  it('refuses to price a model whose rate changes when no time is given, rather than guess', () => {
    expect(priceUsage('gemini-4-argon', oneOfEach)).toEqual({ kind: 'unpriced', model: 'gemini-4-argon' })
  })

  it('lists every change in date order, after the date the row was read', () => {
    for (const [model, rate] of Object.entries(PRICES)) {
      const froms = (rate.changes ?? []).map((c) => c.from)
      expect(froms, model).toEqual([...froms].sort())
      for (const from of froms) expect(from, model).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })
})

describe('December list rates', () => {
  it.each([
    ['claude-opus-5-6', 0.0372],
    ['claude-sonnet-5-6', 0.0186],
    ['gpt-6.3-astra', 0.0784],
    ['gemini-helium', 0.009075],
  ])('prices %s for 1,000 tokens in each column', (model, expected) => {
    expect(priceOf(model, usage({
      inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 1000,
      cacheWrite5mTokens: 1000, cacheWrite1hTokens: 1000,
    }))).toBeCloseTo(expected, 12)
  })

  it.each([
    ['gpt-6.3-astra', 272_000, 1.216],
    ['gpt-6.3-astra', 272_001, 2.428016],
    ['claude-haiku-5-5', 100_000, 0.00675],
    ['claude-haiku-5-5', 100_001, 0.0337505],
  ])('selects the full-call rate for %s at %i prompt tokens', (model, length, expected) => {
    const cached = length >= 272_000 ? 130_000 : 40_000
    const write = 10_000
    expect(priceOf(model, usage({
      inputTokens: length - cached - write, cacheReadTokens: cached,
      cacheWrite5mTokens: write, outputTokens: 200,
    }))).toBeCloseTo(expected, 12)
  })

  it('marks a GPT-6.2 Sol write with no retention window unpriced', () => {
    expect(priceUsage('gpt-6.2-sol', usage({ cacheWriteUnknownTokens: 42 })))
      .toEqual({ kind: 'unpriced', model: 'gpt-6.2-sol' })
  })

  it('charges recorded Gemini 4 writes only from January 12', () => {
    const writes = usage({ cacheWriteUnknownTokens: 1000 })
    expect(priceUsageAt('gemini-4-neon', writes, instant(Date.UTC(2027, 0, 12) - 1)))
      .toMatchObject({ kind: 'priced', dollars: 0 })
    expect(priceUsageAt('gemini-4-neon', writes, instant(Date.UTC(2027, 0, 12))))
      .toMatchObject({ kind: 'priced', dollars: 0.00375 })
  })
})
