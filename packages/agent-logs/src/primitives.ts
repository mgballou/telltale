/**
 * The primitive vocabulary. Brands, identifiers, time, money.
 *
 * No policy lives here and none may. Everything in this file is total: it
 * either returns a value or throws a typed error, and it never reads a clock,
 * a random source or anything outside its arguments.
 *
 * Lifted from `orrery/packages/deciding/src/primitives.ts` and trimmed.
 * The daemon-only ids (`TaskId`, `PaneId`, `LaneId`,
 * `RuleId`, `LockId`, `InstanceId`), `ClockFace`, `Zone`, the url brand and
 * `JsonValue` stay behind. `StepId` and `ProjectId` are new. `AbsPath` came
 * over on 27 Nov 2026 for the session heads, widened past POSIX.
 */

import { InvalidIdentifier, InvalidPath, InvalidQuantity } from './errors.js'

/**
 * Passing a `SessionId` where a `RunId` belongs fails typecheck.
 */
export type Brand<T, B extends string> = T & { readonly __brand: B }

/**
 * A brand is phantom: nothing at runtime witnesses it, so no type guard can
 * express the narrowing. This is the one place the package permits `as`, and
 * it is permitted exactly once. Every branded value is built here.
 */
export function brand<T, B extends string>(value: T): Brand<T, B> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- phantom brand has no runtime witness; every branded value is built here
  return value as Brand<T, B>
}

export function checkedIdentifier(value: string, what: string): string {
  if (value.length === 0) throw InvalidIdentifier.empty(what)
  if (value.trim() !== value) throw InvalidIdentifier.padded(what, value)
  return value
}

/* ------------------------------------------------------------------ ids -- */

export type RunId = Brand<string, 'RunId'>
export type SessionId = Brand<string, 'SessionId'>
export type SourceId = Brand<string, 'SourceId'>
export type StepId = Brand<string, 'StepId'>
export type ProjectId = Brand<string, 'ProjectId'>

export const runId = (s: string): RunId => brand(checkedIdentifier(s, 'A run id'))
export const sessionId = (s: string): SessionId => brand(checkedIdentifier(s, 'A session id'))
export const sourceId = (s: string): SourceId => brand(checkedIdentifier(s, 'A source id'))
export const stepId = (s: string): StepId => brand(checkedIdentifier(s, 'A step id'))
export const projectId = (s: string): ProjectId => brand(checkedIdentifier(s, 'A project id'))

/* ----------------------------------------------------------------- time -- */

/** A point on the timeline, as epoch milliseconds. Never read, always passed. */
export type Instant = Brand<number, 'Instant'>

/** A span, in milliseconds. Signed: `since` may return a negative span. */
export type Duration = Brand<number, 'Duration'>

export function instant(epochMillis: number): Instant {
  if (!Number.isFinite(epochMillis)) throw InvalidQuantity.notFinite('An instant', epochMillis)
  if (!Number.isInteger(epochMillis)) throw InvalidQuantity.notInteger('An instant', epochMillis)
  return brand(epochMillis)
}

export function duration(ms: number): Duration {
  if (!Number.isFinite(ms)) throw InvalidQuantity.notFinite('A duration', ms)
  if (!Number.isInteger(ms)) throw InvalidQuantity.notInteger('A duration', ms)
  return brand(ms)
}

export const millis = (n: number): Duration => duration(n)
export const secs = (n: number): Duration => duration(n * 1_000)
export const mins = (n: number): Duration => duration(n * 60_000)
export const hours = (n: number): Duration => duration(n * 3_600_000)

export const addTo = (at: Instant, span: Duration): Instant => instant(at + span)
export const subtractFrom = (at: Instant, span: Duration): Instant => instant(at - span)

/** Positive when `later` is after `earlier`. */
export const since = (later: Instant, earlier: Instant): Duration => duration(later - earlier)

export const isBefore = (a: Instant, b: Instant): boolean => a < b
export const isAfter = (a: Instant, b: Instant): boolean => a > b
export const isAtOrAfter = (a: Instant, b: Instant): boolean => a >= b

export const earliest = (a: Instant, b: Instant): Instant => (a <= b ? a : b)
export const latest = (a: Instant, b: Instant): Instant => (a >= b ? a : b)

export const longer = (a: Duration, b: Duration): Duration => (a >= b ? a : b)
export const plusDuration = (a: Duration, b: Duration): Duration => duration(a + b)

/* ---------------------------------------------------------------- money -- */

export type Dollars = Brand<number, 'Dollars'>

/** Dollars per window point. What the calibrator learns. */
export type CostPerPoint = Brand<number, 'CostPerPoint'>

/** A window figure, 0…100, as the pane painted it. */
export type Percent = Brand<number, 'Percent'>

export function dollars(amount: number): Dollars {
  if (!Number.isFinite(amount)) throw InvalidQuantity.notFinite('A dollar amount', amount)
  if (amount < 0) throw InvalidQuantity.negative('A dollar amount', amount)
  return brand(amount)
}

export function costPerPoint(rate: number): CostPerPoint {
  if (!Number.isFinite(rate)) throw InvalidQuantity.notFinite('A cost per point', rate)
  if (rate < 0) throw InvalidQuantity.negative('A cost per point', rate)
  return brand(rate)
}

export function percent(value: number): Percent {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite('A percentage', value)
  if (value < 0 || value > 100) throw InvalidQuantity.outOfRange('A percentage', value, 0, 100)
  return brand(value)
}

/**
 * **How much of a pot is spent, as a percent of the whole, and it may pass 100.**
 *
 * Every budget is a pot, a period and a position in it, so "spent 105% of
 * Copilot's 13,000 credits" is an ordinary reading. A `Percent` is a share of
 * a whole and stops at 100, so an overspent account had no value to be: its
 * reader threw, or clamped to 100 and lost how far past the whole it was. This
 * is what a pool reading carries. `percent()` stays strict for what really is
 * a share of a whole, such as a pane's window or a ceiling.
 *
 * Negative and non-finite figures are still refused: nothing is spent below
 * nothing, and a NaN is a reader that measured nothing.
 */
export type SpentShare = Brand<number, 'SpentShare'>

export function spentShare(value: number): SpentShare {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite('A spent share', value)
  if (value < 0) throw InvalidQuantity.negative('A spent share', value)
  return brand(value)
}

/** A share of a whole is a spent share that is not overdrawn. */
export const spentShareOf = (p: Percent): SpentShare => brand(p)

/** Points spent past the whole pot; zero for a pot at or under 100. */
export const overdrawnBy = (spent: SpentShare): number => Math.max(0, spent - 100)

export const NO_DOLLARS: Dollars = dollars(0)

export const plusDollars = (a: Dollars, b: Dollars): Dollars => dollars(a + b)

/** Never negative: a shortfall is a separate reading, not a negative balance. */
export const minusDollars = (a: Dollars, b: Dollars): Dollars => dollars(Math.max(0, a - b))

export const shortfall = (needed: Dollars, available: Dollars): Dollars =>
  dollars(Math.max(0, needed - available))

export const atPoints = (points: Percent, rate: CostPerPoint): Dollars => dollars(points * rate)

export const isAtLeast = (a: Dollars, b: Dollars): boolean => a >= b

/* ---------------------------------------------------------------- paths -- */

/**
 * An absolute path as a log recorded it: POSIX (`/home/dev/app`), a Windows
 * drive (`C:\dev\app` or `C:/dev/app`), or a UNC share such as
 * `\\wsl.localhost\Ubuntu\home\dev`. It is
 * not resolved, normalized or checked against a disk: a head read on one
 * machine may name a path that only exists on another.
 */
export type AbsPath = Brand<string, 'AbsPath'>

const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/

/** The test `absPath` applies, for callers that must not throw. */
export const isAbsolutePath = (value: string): boolean =>
  value.length > 0 && value.trim() === value && ABSOLUTE.test(value)

export function absPath(value: string): AbsPath {
  checkedIdentifier(value, 'A path')
  if (!ABSOLUTE.test(value)) throw InvalidPath.notAbsolute(value)
  return brand(value)
}

function separatorOf(base: AbsPath): '/' | '\\' {
  if (base.startsWith('\\\\') || /^[A-Za-z]:\\/.test(base)) return '\\'
  if (base.includes('\\') && !base.includes('/')) return '\\'
  return '/'
}

/** Joins `parts` onto `base`, keeping `base`'s own path separator. */
export function joinPath(base: AbsPath, ...parts: readonly string[]): AbsPath {
  const sep = separatorOf(base)
  const segments: string[] = []
  for (const part of parts) {
    for (const seg of part.split(/[\\/]+/)) {
      if (seg.length > 0 && seg !== '.') segments.push(seg)
    }
  }
  if (segments.length === 0) return base
  const prefix = base.endsWith('/') || base.endsWith('\\') ? base : `${base}${sep}`
  return absPath(`${prefix}${segments.join(sep)}`)
}
