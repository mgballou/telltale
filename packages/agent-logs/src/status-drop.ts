/**
 * The Claude Code status-line payload, read as plan-window figures.
 *
 * Claude Code hands its status line command the whole accounting as JSON on
 * every message, and an installation's status line can write that JSON down
 * before it renders it. One file per pane or session, replaced in place:
 *
 * ```
 * ~/.claude/statusline/w4R-p1.json
 * ```
 *
 * `rate_limits` holds `five_hour` and `seven_day`, each with a
 * `used_percentage` and a `resets_at` **in epoch seconds**. Both windows
 * arrive with a reset that is a moment, not a clock face with no date.
 *
 * **Liveness is the presence of the five-hour block, and nothing else.** An
 * idle pane repaints its last line forever, and the payload it writes with it
 * carries `seven_day` alone. On 4 September three panes nobody had spoken to
 * for hours still wrote weekly figures in the forties, while four working
 * panes wrote 1 and 6: the same account, the same minute, the same
 * `resets_at`, a forty-point spread. The four were right.
 * `fixtures/statusline/` holds those seven files.
 *
 * **This module reads and does not judge.** It says what each payload held and
 * whether it was live. Taking the highest of them, or refusing one for being
 * stale, belongs to the caller.
 *
 * Lifted from `helm-core/packages/harness/src/status-drop.ts`,
 * with the window parse taken from
 * `orrery/packages/deciding/src/adapters/claude-code.ts`:
 *
 * - A figure above 100 is kept as a `SpentShare`, not refused. An overspent
 *   plan is a real reading.
 * - A drop has no `PaneId`. The file name is its key, and the caller supplies
 *   it. The directory reader is in `./node/status-drop-reader.ts`.
 *
 * Pure: no Node API, no clock. It typechecks with `"types": []`.
 */

import type { Instant, SpentShare } from './primitives.js'
import { instant, spentShare } from './primitives.js'

/**
 * One window out of a payload: the share spent, and when it resets.
 *
 * `used` may pass 100. `resetAt` is `null` when the payload named no reset:
 * *nobody read one*, not *this window has no reset*.
 */
export interface DropWindow {
  readonly used: SpentShare
  readonly resetAt: Instant | null
}

/** What one payload said, at the moment its file was last written. */
export interface StatusDrop {
  /**
   * **Whether the writer was working when it wrote this.**
   *
   * The five-hour block is present on a pane that is spending the window and
   * absent on one that is repainting a copy. That is the whole test. It sits
   * beside `five` because they answer different questions: this is what the
   * instrument said, and `five` is what could be read out of it.
   */
  readonly live: boolean
  /** When the file was last written. The payload carries no timestamp of its own. */
  readonly writtenAt: Instant
  /** The five-hour window, or `null` when the payload had no readable one. */
  readonly five: DropWindow | null
  /** The seven-day window, or `null` when the payload had no readable one. */
  readonly week: DropWindow | null
}

/**
 * A drop with the key of the file it came from: the file name without
 * `.json`. That is a pane (`w4R-p1`), a session (`session-<uuid>`) or any
 * source string the writer chose. The payload names none of them itself.
 */
export type KeyedStatusDrop = StatusDrop & { readonly key: string }

/** The two halves of a key that holds exactly one dash. */
export interface DropKeyParts {
  readonly left: string
  readonly right: string
}

const DROP_EXTENSION = '.json'

/**
 * `w4R-p1.json` → `w4R-p1`. `null` for a name that is not a `.json` file or
 * has nothing before the extension.
 */
export function dropKeyOfName(name: string): string | null {
  if (!name.endsWith(DROP_EXTENSION)) return null
  const key = name.slice(0, -DROP_EXTENSION.length)
  return key.length === 0 ? null : key
}

/**
 * `w4R-p1` → `{ left: 'w4R', right: 'p1' }`.
 *
 * A writer with a pane to name writes `<workspace>-<pane>`: herdr's colon is
 * not a file name, so the writer swaps it for a dash. This takes it apart
 * again and does not swap the colon back, because a key is not a pane here.
 *
 * Exactly one dash, with something either side. A writer with no pane falls
 * back to the session id, and `session-<uuid>` has five dashes. It would
 * otherwise read as a pane called `session` with a uuid for a window, so it
 * yields `null`, and so does a key with no dash at all. Such a key is still a
 * key. It just does not split.
 */
export function splitDropKey(key: string): DropKeyParts | null {
  const parts = key.split('-')
  if (parts.length !== 2) return null
  const [left, right] = parts
  if (left === undefined || right === undefined) return null
  if (left.length === 0 || right.length === 0) return null
  return { left, right }
}

/**
 * One file's text, read. `null` when the text is not JSON, is not an object,
 * or carries no `rate_limits` object. A payload with `rate_limits` but no
 * readable window still yields a drop, with both windows `null`.
 *
 * Total: it never throws. `writtenAt` is the caller's, from the file system.
 */
export function dropOf(raw: string, writtenAt: Instant): StatusDrop | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const limits = parsed['rate_limits']
  if (!isRecord(limits)) return null

  const fiveBlock = limits['five_hour']
  return {
    live: isRecord(fiveBlock),
    writtenAt,
    five: windowOf(fiveBlock),
    week: windowOf(limits['seven_day']),
  }
}

/**
 * `{ "used_percentage": 6, "resets_at": 1788858000 }` → a window.
 *
 * A figure above 100 is kept: `SpentShare` allows it, and an account past its
 * plan is a reading to show, not a payload to refuse. A negative, a string or
 * a non-finite figure is not a reading, and the window is `null`.
 */
function windowOf(block: unknown): DropWindow | null {
  if (!isRecord(block)) return null

  const spent = block['used_percentage']
  if (typeof spent !== 'number' || !Number.isFinite(spent) || spent < 0) return null

  return { used: spentShare(spent), resetAt: resetOf(block['resets_at']) }
}

/**
 * **`resets_at` is epoch seconds and an `Instant` is epoch milliseconds.** The
 * thousand is this seam's to apply. Applied in the wrong direction it reads as
 * a reset in 1970.
 */
function resetOf(value: unknown): Instant | null {
  if (typeof value !== 'number') return null
  const millis = Math.round(value * 1000)
  return Number.isFinite(millis) ? instant(millis) : null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
