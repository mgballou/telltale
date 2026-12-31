// `StatCell`: one hairline-framed figure, an 11px mono label
// above an 18px mono value. Bespoke: shadcn's Card carries more chrome than the instrument look.
//
// - Loading shows `—` in `--rx-fg-muted`. A cell with no price shows `est. —`, never a bare `—`
//   (the formatter's `CostText.value`), and its reason beside it: `$41.20+ (3 unpriced)`.
// - `secondary` and `unavailableReason` go in the hover tooltip (`string` kind), so
//   the cell takes keyboard focus only when it has one.
// - Zero waits read in `--rx-fg-dim`.
// - A cell grows from its content's width and never shrinks below it, so `2 · 30m 12s` never
//   clips; StatStrip scrolls when the window is too narrow.

import { cn } from '@/lib/utils'

import { useHoverTip } from './primitives/tooltip'

export type StatCellStatus = 'ok' | 'loading' | 'unmeasured' | 'unavailable';

export interface StatCellProps {
  readonly label: string; // e.g., "Est. $", "Steps", "Active", "Tokens", "Waits"
  readonly value: string; // formatted primary value, e.g., "$1,206", "286", "2 · 1m 36s"
  readonly secondary?: string; // optional sub-text, shown on hover (e.g., every token)
  readonly status?: StatCellStatus;
  readonly unavailableReason?: string; // e.g., "api_billed" or CostEstimate.why
  readonly inlineNote?: string; // optional shorter text beside the value
  /** Makes the cell a button. */
  readonly onPress?: () => void;
  readonly emphasize?: boolean; // optional subtle emphasis for leading Est. $ cell
}

/** The tooltip's words: the secondary detail, then the reason, or null for no tooltip. */
export function statTipText(secondary: string | undefined, unavailableReason: string | undefined): string | null {
  const parts = [secondary, unavailableReason].filter((x): x is string => x !== undefined && x !== '')
  return parts.length === 0 ? null : parts.join(' · ')
}

export function StatCell({ label, value, secondary, status = 'ok', unavailableReason, inlineNote = unavailableReason, onPress, emphasize = false }: StatCellProps) {
  const loading = status === 'loading'
  const shown = loading ? '—' : value
  const tip = useHoverTip(loading ? null : statTipText(secondary, unavailableReason))
  const zeroWaits = label === 'Waits' && /^0(\s|$)/.test(value)
  const note = status === 'unmeasured' && inlineNote !== undefined && inlineNote !== '' ? inlineNote : null

  const Cell = onPress === undefined ? 'div' : 'button'

  return (
    <Cell
      {...(onPress === undefined ? { role: 'group' } : { type: 'button' as const, onClick: onPress })}
      aria-label={`${label}: ${shown}${note === null ? '' : ` (${unavailableReason ?? note})`}`}
      tabIndex={tip.card === null ? undefined : 0}
      data-testid="stat-cell"
      data-label={label}
      data-status={status}
      className={cn(
        'min-w-[96px] flex-[1_0_auto] rounded-md border bg-rx-bar px-[12px] py-[8px] font-mono',
        emphasize ? 'border-rx-border-strong' : 'border-rx-border',
        onPress !== undefined && 'flex cursor-default flex-col justify-start text-left hover:border-rx-border-strong hover:bg-rx-hover',
        (tip.card !== null || onPress !== undefined) && 'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus',
        // A pressed cell keeps the focus, and the strip clips a ring drawn outside it.
        onPress !== undefined ? 'focus-visible:-outline-offset-2' : tip.card !== null && 'focus-visible:outline-offset-1',
      )}
      {...tip.bind}
    >
      <div className="truncate text-micro font-normal text-rx-dim" data-slot="label">
        {label}
      </div>
      <div className="mt-[2px] flex min-w-0 items-baseline gap-[6px] whitespace-nowrap">
        <span
          data-slot="value"
          className={cn(
            'truncate text-kpi tabular-nums',
            loading ? 'text-rx-muted' : status === 'unmeasured' || status === 'unavailable' || zeroWaits ? 'text-rx-dim' : 'text-rx-fg',
          )}
        >
          {shown}
        </span>
        {note !== null && !loading ? (
          <span data-slot="note" className="truncate text-data text-rx-dim">
            ({note})
          </span>
        ) : null}
      </div>
      {tip.card}
    </Cell>
  )
}
