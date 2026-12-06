// `StatStrip`: a row of `StatCell`s. `spaced` is the Record
// screen's: equal-width cards 8px apart. `joined` is the Project screen's one bordered box
// with 1px dividers; that screen is not built yet, and it is drawn here only because it costs two
// class names.
// A narrow window scrolls the strip sideways, so no cell clips.

import { cn } from '@/lib/utils'

import { StatCell } from './StatCell'
import type { StatCellProps } from './StatCell'

export interface StatStripProps {
  readonly items: readonly StatCellProps[];
  readonly layout: 'joined' | 'spaced'; // 'joined' with internal 1px dividers (04), 'spaced' 8px gap cards (06, 07)
  readonly loading?: boolean;
  readonly error?: string | null;
}

export function StatStrip({ items, layout, loading = false, error = null }: StatStripProps) {
  return (
    <section aria-label="Summary metrics" data-testid="stat-strip" data-layout={layout} className="min-w-0">
      {error !== null ? (
        <div role="alert" data-testid="stat-strip-error" className="truncate px-[var(--rx-space-md)] py-1 font-mono text-micro text-bad">
          {error}
        </div>
      ) : null}
      <div
        className={cn(
          'flex min-h-[60px] overflow-x-auto',
          layout === 'spaced' ? 'gap-[8px]' : 'rounded-md border border-rx-border bg-rx-panel [&>[data-testid=stat-cell]]:rounded-none [&>[data-testid=stat-cell]]:border-0 [&>[data-testid=stat-cell]+[data-testid=stat-cell]]:border-l',
        )}
      >
        {items.map((item) => (
          <StatCell key={item.label} {...item} {...(loading ? { status: 'loading' } : {})} />
        ))}
      </div>
    </section>
  )
}
