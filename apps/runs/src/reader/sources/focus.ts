// The focus rule: when the window regains focus five minutes or more after
// the last scan finished, the UI asks for an incremental rescan of every source. Sooner, or
// while a scan runs, it asks nothing. The reader never watches folders; the UI owns this
// timer.

import type { ReaderClient } from '../api'

/** Five minutes. */
export const FOCUS_RESCAN_AFTER_MS = 5 * 60 * 1000

export interface FocusState {
  /** Epoch ms, from the injected clock. */
  readonly now: number
  /** Epoch ms when the last scan finished, however it ended; null before the first. */
  readonly lastScanFinishedAt: number | null
  readonly scanning: boolean
}

/** True when a focus now should start a rescan. A window that has seen no scan finish asks for one. */
export function focusRescanDue(state: FocusState): boolean {
  if (state.scanning) return false
  if (state.lastScanFinishedAt === null) return true
  return state.now - state.lastScanFinishedAt >= FOCUS_RESCAN_AFTER_MS
}

/** The part of `window` the watcher uses. */
export interface FocusTarget {
  addEventListener(type: 'focus', handler: () => void): void
  removeEventListener(type: 'focus', handler: () => void): void
}

/**
 * Applies the rule to `target`'s focus events, with the times of `client`'s scan events.
 * Install it with the reader, before the launch scan starts. Returns a function that stops it.
 */
export function watchFocus(
  client: Pick<ReaderClient, 'subscribe' | 'rescanSources'>,
  target: FocusTarget,
  now: () => number,
): () => void {
  let scanning = false
  let lastScanFinishedAt: number | null = null
  const stopEvents = client.subscribe((event) => {
    if (event.kind === 'scan-started') scanning = true
    if (event.kind === 'scan-finished') {
      scanning = false
      lastScanFinishedAt = now()
    }
  })
  const onFocus = (): void => {
    if (!focusRescanDue({ now: now(), lastScanFinishedAt, scanning })) return
    // Counted as scanning at once, so a second focus before scan-started asks nothing.
    scanning = true
    void client.rescanSources({ sourceIds: null, mode: 'incremental' }).then((reply) => {
      if (!reply.ok) scanning = false
    })
  }
  target.addEventListener('focus', onFocus)
  return () => {
    stopEvents()
    target.removeEventListener('focus', onFocus)
  }
}
