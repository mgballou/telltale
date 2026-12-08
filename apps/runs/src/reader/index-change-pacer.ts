/**
 * Watch a changing index and send at most once per gap. If a timer wakes just before the
 * deadline, retry for the remaining time instead of losing that tick to the next full interval.
 */
export function watchIndexChanges(
  clock: () => number,
  lastChangedAt: () => number,
  stamp: () => string,
  changed: () => void,
  gapMs: number,
  observed?: (stamp: string) => void,
): () => void {
  let seen = stamp()
  let timer: ReturnType<typeof setTimeout>

  const tick = (): void => {
    const remaining = lastChangedAt() + gapMs - clock()
    if (remaining > 0) {
      timer = setTimeout(tick, remaining)
      return
    }

    const current = stamp()
    observed?.(current)
    if (current !== seen) {
      seen = current
      changed()
    }
    timer = setTimeout(tick, gapMs)
  }

  timer = setTimeout(tick, gapMs)
  return () => {
    clearTimeout(timer)
  }
}
