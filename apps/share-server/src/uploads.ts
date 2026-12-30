/** The limit on uploads from one address. It lives in memory: an address is never stored. */

import { isIPv4 } from 'node:net'

const HOUR_MS = 60 * 60 * 1000
/** Past this many addresses the oldest is dropped, so a flood cannot fill the memory. */
const MAX_ADDRESSES = 50_000

export interface UploadLimit {
  /** Counts one upload. Returns the seconds to wait, or 0 when it may go on. */
  take(address: string, now: number): number
}

export function uploadLimit(perHour: number): UploadLimit {
  const windows = new Map<string, { readonly endsAt: number; used: number }>()
  return {
    take(address, now) {
      const key = networkOf(address)
      const held = windows.get(key)
      if (held !== undefined && held.endsAt > now) {
        if (held.used >= perHour) return Math.ceil((held.endsAt - now) / 1000)
        held.used += 1
        return 0
      }
      // Set anew, so the map stays in the order the windows opened.
      windows.delete(key)
      windows.set(key, { endsAt: now + HOUR_MS, used: 1 })
      for (const [oldest, window] of windows) {
        if (window.endsAt > now && windows.size <= MAX_ADDRESSES) break
        windows.delete(oldest)
      }
      return 0
    },
  }
}

/** An IPv4 address, or the /64 an IPv6 address sits in: one home or host holds a whole /64. */
export function networkOf(address: string): string {
  const plain = address.replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '').toLowerCase()
  if (isIPv4(plain) || !plain.includes(':')) return plain
  const [head = '', tail] = plain.split('::')
  const left = head.split(':').filter(Boolean)
  const right = (tail ?? '').split(':').filter(Boolean)
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length)
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right].slice(0, 4)
  return groups.map((group) => group.replace(/^0+(?=.)/, '')).join(':')
}

/**
 * Who sent a request. With `trustedProxies` of 1, your proxy wrote the last entry of
 * `X-Forwarded-For`, and anything before it is only what the caller claims.
 */
export function senderOf(socketAddress: string, forwardedFor: string | undefined, trustedProxies: number): string {
  if (trustedProxies === 0 || forwardedFor === undefined) return socketAddress
  const hops = [...forwardedFor.split(',').map((hop) => hop.trim()).filter(Boolean), socketAddress]
  return hops[Math.max(0, hops.length - 1 - trustedProxies)] ?? socketAddress
}
