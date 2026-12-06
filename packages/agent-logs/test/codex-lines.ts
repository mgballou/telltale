/**
 * Synthetic Codex rollout lines, built to the shape Codex writes and holding
 * nothing of any real session.
 *
 * Ported from the builders in
 * `helm-core/packages/runtime/test/codex-sessions.test.ts`. The limit-hit
 * message keeps only its generic wording. `limitHitKeyed` is new: the object
 * form of `codex_error_info`, which the reader accepts and no test covered.
 * `test/codex-fixtures-scrubbed.test.ts` checks every line these build.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { instant } from '../src/primitives.js'
import type { Instant } from '../src/primitives.js'

export const CODEX_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'codex')

export const codexFixtureLines = (name: string): readonly string[] =>
  readFileSync(join(CODEX_FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)

/** 03:00 UTC, 2 October 2026, in epoch seconds. */
export const T0 = Date.UTC(2026, 9, 2, 3, 0, 0) / 1000
export const RESET_5H = T0 + 2 * 3600
export const RESET_7D = T0 + 5 * 86400

export const iso = (sec: number): string => new Date(sec * 1000).toISOString()
export const now = (sec: number): Instant => instant(sec * 1000)

/** A `codex` reading: both windows, with a plan and no limit reached. */
export const reading = (sec: number, five: number, week = 40, reset5h = RESET_5H): string =>
  JSON.stringify({
    timestamp: iso(sec),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: 1 } },
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: five, window_minutes: 300, resets_at: reset5h },
        secondary: { used_percent: week, window_minutes: 10080, resets_at: RESET_7D },
        plan_type: 'plus',
        rate_limit_reached_type: null,
      },
    },
  })

/** The line Codex writes after the `codex` one: same shape, no windows. */
export const premium = (sec: number): string =>
  JSON.stringify({
    timestamp: iso(sec),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: { limit_id: 'premium', primary: null, secondary: null },
    },
  })

/** A turn the usage limit ended, with `codex_error_info` as a bare string (CLI 0.156.0). */
export const limitHit = (sec: number): string =>
  JSON.stringify({
    timestamp: iso(sec),
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      last_agent_message: null,
      error: {
        message: 'You’ve hit your usage limit. … try again at 5:10 AM.',
        codex_error_info: 'usage_limit_exceeded',
      },
    },
  })

/** The same claim with `codex_error_info` as an object keyed by it. */
export const limitHitKeyed = (sec: number): string =>
  JSON.stringify({
    timestamp: iso(sec),
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      last_agent_message: null,
      error: {
        message: 'You’ve hit your usage limit.',
        codex_error_info: { usage_limit_exceeded: {} },
      },
    },
  })

/** A line that is neither event, as most of a rollout is. */
export const chatter = (sec: number): string =>
  JSON.stringify({
    timestamp: iso(sec),
    type: 'response_item',
    payload: { text: 'x'.repeat(200) },
  })

/** One of each builder, for the scrub check. */
export const everyBuiltLine = (): readonly string[] => [
  reading(T0, 22),
  premium(T0),
  limitHit(T0),
  limitHitKeyed(T0),
  chatter(T0),
]
