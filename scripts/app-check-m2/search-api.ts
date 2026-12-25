// `search-api`: `search` through the reader client in the built app, timed, for a
// fixed list of ten generic queries. It drives the search readout on `#/readouts`, which marks
// every reply with the length of each list and never the matches.
//
//   node scripts/app-check.mjs scan --cold --timeout 300         once, to leave your profile
//   node scripts/app-check.mjs search-api --timeout 120          your logs, from that profile
//   node scripts/app-check.mjs search-api --corpus --timeout 300 the 10,000-run corpus
//
// The queries are generic on purpose: tool names, file extensions, model families,
// run text, one letter and a word that is nowhere. Never put a word from titles or paths here.
// The first request of all builds the search index; its time is printed on its own.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, seedWarmProfile, sleep, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const TIMES = 20
const LIMIT = 5
const FILES_TOOLS_MAX = 20
const SEARCH_BUDGET_MS = 100
export const SEARCH_QUERIES: readonly { readonly what: string; readonly query: string; readonly expect?: 'title' | 'file' | 'none' }[] = [
  { what: 'tool name 1', query: 'read' },
  { what: 'tool name 2', query: 'write' },
  { what: 'file extension 1', query: '.jsonl', expect: 'file' },
  { what: 'file extension 2', query: '.ts', expect: 'file' },
  { what: 'model family 1', query: 'claude' },
  { what: 'model family 2', query: 'gemini' },
  { what: 'fictional title', query: 'retr', expect: 'title' },
  { what: 'run text 2', query: 'plan', expect: 'title' },
  { what: 'one letter', query: 'e' },
  { what: 'a word with no match', query: 'zqxjvw', expect: 'none' },
]

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--corpus')) prepareCorpusProfile(profile, [])
  else seedWarmProfile(profile, ['--warm'])
}

const quantile = (xs: readonly number[], q: number): number => {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
}

export function assertExpectedSearchMatch(detail: Readonly<Record<string, unknown>>, expected: 'title' | 'file' | 'none'): void {
  if (expected === 'title' && detail['titleHit'] !== true) throw new Error('Search did not match a fictional run title')
  if (expected === 'file' && detail['fileHit'] !== true) throw new Error('Search did not match a fictional file')
  if (expected === 'none' && (typeof detail['matched'] !== 'number' || !Number.isFinite(detail['matched']) || detail['matched'] !== 0)) {
    throw new Error(`Search no-match control expected an explicit finite zero, received ${String(detail['matched'])}`)
  }
}

export function assertTimedSearchReplies(marks: readonly Mark[], expected: number): void {
  if (marks.length !== expected) throw new Error(`Expected ${String(expected)} search replies, received ${String(marks.length)}`)
  for (const mark of marks) {
    if (mark.detail['ok'] !== true) throw new Error('A search reply failed')
    if (typeof mark.detail['elapsed'] !== 'number' || !Number.isFinite(mark.detail['elapsed'])) throw new Error('A search reply had no finite reader timing')
  }
}

/** Fills the fields, clicks `button` and waits for `count` replies. */
async function ask(ctx: CheckContext, query: string, times: number, button: string, count: number): Promise<Mark[]> {
  await ctx.page.getByTestId('search-query').fill(query)
  await ctx.page.getByTestId('search-range').fill('all')
  await ctx.page.getByTestId('search-limit').fill(String(LIMIT))
  await ctx.page.getByTestId('search-times').fill(String(times))
  const from = (await marksFrom(ctx, 'runs:search-reply', 0)).length
  await ctx.page.getByTestId(button).click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, 'runs:search-reply', from)
    if (marks.length >= count) return marks
    if (Date.now() > deadline) throw new Error(`${String(marks.length)} of ${String(count)} search replies came`)
    await sleep(100)
  }
}

export async function runSearchApi(ctx: CheckContext): Promise<void> {
  const corpus = ctx.args.includes('--corpus')
  ctx.info('data', corpus ? 'the 10,000-run corpus, written into the profile' : 'your logs, from the profile the last scan --cold left')

  await openReadouts(ctx, 'search-readout')
  await ctx.step('the launch scan finishes on the readouts route', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const stream = new Stream(ctx)
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
  })

  await ctx.step('the first search builds the search index', async () => {
    const [first] = await ask(ctx, 'a', 1, 'search-run', 1)
    if (first === undefined) throw new Error('The first search returned no reply')
    assertTimedSearchReplies([first], 1)
    ctx.info('first search (builds the index)', `reader ${num(first.detail['elapsed']).toFixed(0)} ms, page ${num(first.detail['wallMs']).toFixed(0)} ms`)
    if (num(first.detail['elapsed']) > SEARCH_BUDGET_MS) throw new Error(`First search exceeds ${String(SEARCH_BUDGET_MS)} ms`)
  })

  for (const { what, query, expect: expected } of SEARCH_QUERIES) {
    await ctx.step(`search ${what}: ${String(TIMES)} requests`, async () => {
      const marks = await ask(ctx, query, TIMES, 'search-run', TIMES)
      assertTimedSearchReplies(marks, TIMES)
      // Every reply is timed, so every reply must hold its matches, not only the last.
      for (const { detail } of marks) {
        if (corpus && expected !== undefined) assertExpectedSearchMatch(detail, expected)
        const broken = [
          num(detail['runs']) > LIMIT ? `runs ${String(num(detail['runs']))} over the limit` : '',
          num(detail['files']) > FILES_TOOLS_MAX ? 'files over 20' : '',
          num(detail['tools']) > FILES_TOOLS_MAX ? 'tools over 20' : '',
          num(detail['byDaySum']) !== num(detail['matched']) ? `matchedByDay sums to ${String(num(detail['byDaySum']))}, not ${String(num(detail['matched']))}` : '',
        ].filter((x) => x !== '')
        if (broken.length > 0) throw new Error(broken.join('; '))
      }
      const d = marks.at(-1)?.detail ?? {}
      const reader = marks.map((m) => num(m.detail['elapsed']))
      const page = marks.map((m) => num(m.detail['wallMs']))
      ctx.info(
        `${what}`,
        `reader p50 ${quantile(reader, 0.5).toFixed(0)} ms, p95 ${quantile(reader, 0.95).toFixed(0)} ms; page p50 ${quantile(page, 0.5).toFixed(0)} ms, p95 ${quantile(page, 0.95).toFixed(0)} ms; ${(num(d['bytes']) / 1000).toFixed(1)} KB`,
      )
      if (quantile(reader, 0.95) > SEARCH_BUDGET_MS) throw new Error(`${what} p95 exceeds ${String(SEARCH_BUDGET_MS)} ms`)
      ctx.info(
        `${what} lists`,
        `runs ${String(num(d['runs']))}, matched ${String(num(d['matched']))} over ${String(num(d['days']))} days, files ${String(num(d['files']))}, tools ${String(num(d['tools']))}, suggestions ${String(num(d['suggestions']))}`,
      )
    })
  }

  await ctx.step('an empty query is an invalid request, and a replaced call is cancelled', async () => {
    const [empty] = await ask(ctx, '', 1, 'search-run', 1)
    const error = empty?.detail['error']
    if (!isRecord(error) || error['kind'] !== 'invalid-request' || error['field'] !== 'query') throw new Error(`The empty query came back ${JSON.stringify(empty?.detail ?? null)}`)
    const [replaced, replacement] = await ask(ctx, 'read', 1, 'search-replace', 2)
    const cancelled = replaced?.detail['error']
    if (!isRecord(cancelled) || cancelled['kind'] !== 'cancelled') throw new Error(`The replaced call came back ${JSON.stringify(replaced?.detail ?? null)}`)
    if (replacement?.detail['ok'] !== true) throw new Error('The replacing call failed')
    ctx.info('refused', 'empty query: invalid-request (query); replaced call: cancelled; its replacement answered')
  })

  await ctx.step('screenshot', async () => {
    await ctx.screenshot(corpus ? 'search-api-corpus' : 'search-api')
  })
}

export default defineCheck({
  description: 'search through the reader client for ten generic queries, timed; an empty query; a replaced call. --corpus uses the 10,000-run corpus.',
  flags: ['--corpus'],
  prepare,
  run: runSearchApi,
})
