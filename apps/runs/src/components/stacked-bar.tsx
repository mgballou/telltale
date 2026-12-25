import { useHoverTip } from './primitives/tooltip'

export interface StackedBarSegment {
  readonly id: string
  readonly label: string
  readonly value: number
  readonly sharePercent: number
  readonly color: string
}

export interface StackedBarProps {
  readonly title?: string
  readonly rowLabel?: string
  readonly segments: readonly StackedBarSegment[]
  readonly heightPx?: number
  readonly loading?: boolean
  readonly emptyMessage?: string
}

function Segment({ segment }: { readonly segment: StackedBarSegment }) {
  const { id, value, sharePercent, label, color } = segment
  const percent = `${String(sharePercent)}%`
  const tip = useHoverTip(`${id} · ${String(value)} (${percent})`)
  return (
    <div
      role="listitem"
      tabIndex={0}
      aria-label={`${id}: ${percent}`}
      className="@container flex min-w-px items-center justify-center hover:brightness-[1.08] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-rx-focus"
      style={{ backgroundColor: color, flex: `${String(value)} 1 0%` }}
      {...tip.bind}
    >
      <span className="hidden truncate px-px text-micro font-bold text-rx-bar @min-[48px]:block">{label}</span>
      {tip.card}
    </div>
  )
}

export function StackedBar({ title, rowLabel, segments, heightPx = 24, loading = false, emptyMessage = 'No data' }: StackedBarProps) {
  return (
    <section aria-label={title ?? rowLabel} className="font-mono text-data text-rx-dim">
      {title && <h2 className="mb-2 text-micro">{title}</h2>}
      <div className="flex items-center" style={{ height: heightPx }}>
        {rowLabel && <span className="w-[92px] shrink-0 pr-1 text-micro leading-tight text-balance">{rowLabel}</span>}
        {loading ? (
          <div aria-busy="true" className="h-full flex-1 rounded-[4px] bg-[#1F2530]" />
        ) : segments.length === 0 ? (
          <div className="grid h-full flex-1 place-items-center rounded-[4px] border border-rx-border bg-rx-panel">{emptyMessage}</div>
        ) : (
          <div role="list" className="flex h-full min-w-0 flex-1 gap-px overflow-hidden rounded-[4px] bg-rx-bar">
            {segments.map((segment) => <Segment key={segment.id} segment={segment} />)}
          </div>
        )}
      </div>
    </section>
  )
}
