/**
 * How figures read. Money, tokens and lengths of time read as they do in the app, and a
 * test holds these to the app's own functions; this package cannot import an app.
 */

import type { SharedCost, SharedTokens } from '../format.js'

const US = 'en-US'

export const countText = (n: number): string => n.toLocaleString(US)

/** `1 step`, `2,210 steps`. */
export const countOf = (n: number, one: string, many = `${one}s`): string => `${countText(n)} ${n === 1 ? one : many}`

/** `$0.00`, `<$0.001`, `$0.078` under a dime, `$3.20`, `$1,284.60`. */
export function dollarsText(dollars: number): string {
  const thousandths = Math.round(dollars * 1000)
  if (dollars > 0 && thousandths === 0) return '<$0.001'
  if (dollars > 0 && thousandths < 100) return `$${(thousandths / 1000).toFixed(3)}`
  return `$${dollars.toLocaleString(US, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** `Est. $3.20`, `Est. $41.20+ (3 unpriced)`, `Est. — (unmeasured)`. */
export function costText(cost: SharedCost): string {
  if (cost.kind === 'priced') return `Est. ${dollarsText(cost.dollars)}`
  if (cost.kind === 'partial') return `Est. ${dollarsText(cost.dollars)}+ (${String(cost.unpriced)} unpriced)`
  return `Est. — (${cost.kind})`
}

/** `4.1M tok`, `840K tok`, `9.5K tok`, `512 tok`. */
export function tokensText(tokens: number): string {
  if (tokens >= 999_950_000) return `${(tokens / 1e9).toFixed(1)}B tok`
  if (tokens >= 999_500) return `${(tokens / 1e6).toFixed(1)}M tok`
  if (tokens >= 9_950) return `${String(Math.round(tokens / 1e3))}K tok`
  if (tokens >= 1_000) return `${(tokens / 1e3).toFixed(1)}K tok`
  return `${String(tokens)} tok`
}

/** Every token of a run, or why there is no count. */
export const totalText = (tokens: SharedTokens): string =>
  tokens.kind === 'measured'
    ? tokensText(tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite)
    : 'tokens not in the log'

/** `0s`, `24s`, `1m 36s`, `41m`, `1h 12m`, `22h`, `15d 6h`. */
export function durationText(ms: number): string {
  const two = (n: number, size: number, big: string, small: string): string =>
    n % size === 0 ? `${String(n / size)}${big}` : `${String(Math.floor(n / size))}${big} ${String(n % size)}${small}`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${String(seconds)}s`
  if (seconds < 3600) return two(seconds, 60, 'm', 's')
  const minutes = Math.round(ms / 60_000)
  if (minutes < 24 * 60) return two(minutes, 60, 'h', 'm')
  return two(Math.round(ms / 3_600_000), 24, 'd', 'h')
}

/** A step's length: `0.4s` under ten seconds, where whole seconds would hide the difference. */
export const stepText = (ms: number | null): string => {
  if (ms === null) return 'not recorded'
  return ms < 9_950 ? `${(ms / 1000).toFixed(1)}s` : durationText(ms)
}

/** `Nov 20, 2026, 16:39 UTC`. The page runs no script, so it cannot know the reader's zone. */
export const momentText = (at: number | Date): string =>
  `${new Intl.DateTimeFormat(US, { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23', timeZone: 'UTC' }).format(at)} UTC`

/** `Dec 11, 2026` for `2026-12-11`. */
export const dayText = (date: string): string =>
  new Intl.DateTimeFormat(US, { dateStyle: 'medium', timeZone: 'UTC' }).format(Date.parse(`${date}T00:00:00Z`))
