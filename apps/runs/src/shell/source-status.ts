// The status dot on the top bar's `Sources (n)` button.
// Pure, so the shell test and the reader share one rule.

import type { Source } from 'agent-logs'

/** What the dot shows. `null`: no dot. */
export type SourceDot = 'scanning' | 'warning' | 'error' | null

/**
 * The dot for a set of sources. A scan in progress shows first: the scan may change the other
 * statuses, so a dot comes with the scan and clears when it ends. After
 * it, the worst `Source.status` shows (error over warning). `ok` shows no dot.
 */
export function sourceDot(sources: readonly Pick<Source, 'status'>[], scanning: boolean): SourceDot {
  if (scanning || sources.some((s) => s.status === 'scanning')) return 'scanning'
  if (sources.some((s) => s.status === 'error')) return 'error'
  if (sources.some((s) => s.status === 'warning')) return 'warning'
  return null
}
