// What the app asks of the system it runs on: how it names keys, and what the person set for
// motion and contrast. Each is read when it is needed, so a setting changed while the app is open
// takes hold on the next move or frame.

import { useSyncExternalStore } from 'react'

export function isMac(userAgent: string = navigator.userAgent): boolean {
  return userAgent.includes('Mac')
}

/** The search key as this system writes it: `⌘K` on a Mac, `Ctrl+K` elsewhere. Every place that prints the key reads it here. */
export function searchKeys(userAgent?: string): string {
  return isMac(userAgent) ? '⌘K' : 'Ctrl+K'
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'
const FORCED_COLORS = '(forced-colors: active)'

const query = (media: string): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia(media) : null)

/** The person asked their system for less motion: camera moves and fades land at once. */
export const reducedMotion = (): boolean => query(REDUCED_MOTION)?.matches ?? false

/** The system draws the page in its own few colors, as a Windows contrast theme does. */
export const forcedColors = (): boolean => query(FORCED_COLORS)?.matches ?? false

function onForcedColors(changed: () => void): () => void {
  const list = query(FORCED_COLORS)
  list?.addEventListener('change', changed)
  return () => {
    list?.removeEventListener('change', changed)
  }
}

/** `forcedColors`, and a render when it changes: a canvas reads its colors again then. */
export const useForcedColors = (): boolean => useSyncExternalStore(onForcedColors, forcedColors)
