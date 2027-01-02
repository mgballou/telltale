// Where the keyboard is after a screen changes. A screen that unmounts takes the focused element
// with it, and the webview then puts focus on the page's body: no ring shows, and a screen reader
// says nothing.
//
// - A new screen gets focus in its canvas, marked `data-focus-home`, or on `<main>` when it has none.
// - A screen the person comes back to gets focus where it was, if that has a `data-focus-key`. The
//   thing may still be loading, so `<main>` holds focus until it is there.
// - Focus on something that is then removed, such as a filter chip, goes to the nearest control left.
//
// Focus the person has put elsewhere, in the top bar or a dialog, is never moved.

import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

/** Waits this long for what had focus to load again. */
const RETURN_MS = 10_000
const CONTROL = 'button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]'

const isLost = (main: HTMLElement): boolean => document.activeElement === null || document.activeElement === document.body || document.activeElement === main

/** The element and each one around it, up to and without `main`. */
function pathOf(el: Element, main: HTMLElement): readonly Element[] {
  const path: Element[] = []
  for (let at: Element | null = el; at !== null && at !== main; at = at.parentElement) path.push(at)
  return path
}

/** `screen` names the screen and what it shows; `home` is true for the Index, where every way back ends. */
export function useScreenFocus(mainRef: RefObject<HTMLElement | null>, screen: string, home: boolean): void {
  const held = useRef(new Map<string, string>())
  const screenRef = useRef(screen)
  /** The `data-focus-key` still to come, and when to stop waiting. */
  const wanted = useRef<{ readonly key: string; readonly until: number } | null>(null)
  const focusedPath = useRef<readonly Element[]>([])

  useEffect(() => {
    const main = mainRef.current
    if (main === null) return
    const onFocus = (event: FocusEvent): void => {
      if (!(event.target instanceof Element) || event.target === main) return
      wanted.current = null
      focusedPath.current = pathOf(event.target, main)
      const key = event.target.getAttribute('data-focus-key')
      if (key === null) held.current.delete(screenRef.current)
      else held.current.set(screenRef.current, key)
    }
    const onChange = (): void => {
      const want = wanted.current
      if (want !== null) {
        if (!isLost(main) || performance.now() > want.until) wanted.current = null
        else main.querySelector<HTMLElement>(`[data-focus-key="${want.key}"]`)?.focus({ preventScroll: true })
        return
      }
      const [focused, ...around] = focusedPath.current
      if (focused === undefined || focused.isConnected || document.activeElement !== document.body) return
      focusedPath.current = []
      if (document.querySelector('[role="dialog"]') !== null) return
      const left = around.filter((el) => el.isConnected).map((el) => el.querySelector<HTMLElement>(CONTROL)).find((el) => el !== null)
      ;(left ?? main).focus({ preventScroll: true })
    }
    main.addEventListener('focusin', onFocus)
    const observer = new MutationObserver(onChange)
    observer.observe(main, { childList: true, subtree: true, attributeFilter: ['data-focus-key'] })
    return () => {
      main.removeEventListener('focusin', onFocus)
      observer.disconnect()
    }
  }, [mainRef])

  useEffect(() => {
    if (screenRef.current === screen) return
    screenRef.current = screen
    focusedPath.current = []
    wanted.current = null
    const key = held.current.get(screen)
    // Back on the Index, the screens past it start afresh, as their tables and tabs do.
    if (home) held.current.clear()
    const main = mainRef.current
    if (main === null || !isLost(main) || document.querySelector('[role="dialog"]') !== null) return
    const back = key === undefined ? null : main.querySelector<HTMLElement>(`[data-focus-key="${key}"]`)
    if (key !== undefined && back === null) wanted.current = { key, until: performance.now() + RETURN_MS }
    const start = key === undefined ? main.querySelector<HTMLElement>('[data-focus-home]') : back
    ;(start ?? main).focus({ preventScroll: true })
  }, [mainRef, screen, home])
}
