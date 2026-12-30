// `ColorLegend`: a compact key of swatches and short labels beside a chart or timeline.
// One row that wraps when narrow. A swatch is a 7 px dot, or a short dashed line for a mark
// drawn as dashes (a wait on the river). The swatches are decorative; the labels carry the
// meaning.

import { cn } from '@/lib/utils'

export interface ColorLegendItem {
  readonly id: string
  readonly label: string
  /** A color token as CSS, such as `var(--rx-tool-read)`. */
  readonly color: string
  /** `dot` by default; `dash` for a mark drawn as a dashed line; `cross` and `upright` for marks known by their shape. */
  readonly swatch?: 'dot' | 'dash' | 'cross' | 'upright'
}

/** The cross of a failure, in the legend, the table and the river. With a `label` it is an image; without, decoration. */
export function CrossMark({ color, label }: { readonly color: string; readonly label?: string }) {
  return (
    <svg {...(label === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label })} width="8" height="8" viewBox="0 0 8 8" className="shrink-0">
      <path d="M1 1l6 6M7 1l-6 6" stroke={color} strokeWidth="1.5" fill="none" />
    </svg>
  )
}

export interface ColorLegendProps {
  readonly items: readonly ColorLegendItem[]
  readonly swatchSizePx?: number
  readonly ariaLabel: string
  readonly className?: string
}

/** A dash swatch's width: two dashes and the gap between. */
const DASH_WIDTH_PX = 14

export function ColorLegend({ items, swatchSizePx = 7, ariaLabel, className }: ColorLegendProps) {
  if (items.length === 0) return null
  return (
    <ul
      role="list"
      aria-label={ariaLabel}
      data-testid="color-legend"
      className={cn('m-0 flex list-none flex-wrap items-center gap-x-[12px] gap-y-[2px] p-0 font-mono text-micro font-normal leading-[18px] text-rx-fg', className)}
    >
      {items.map((item) => (
        <li key={item.id} data-item={item.id} className="flex items-center gap-[6px] whitespace-nowrap">
          {item.swatch === 'dash' ? (
            <span aria-hidden="true" className="inline-block" style={{ width: DASH_WIDTH_PX, height: 0, borderTop: `2px dashed ${item.color}` }} />
          ) : item.swatch === 'cross' ? (
            <CrossMark color={item.color} />
          ) : item.swatch === 'upright' ? (
            <span aria-hidden="true" className="inline-block" style={{ width: 0, height: 11, borderLeft: `1px dashed ${item.color}` }} />
          ) : (
            <span aria-hidden="true" className="inline-block rounded-full" style={{ width: swatchSizePx, height: swatchSizePx, backgroundColor: item.color }} />
          )}
          <span>{item.label}</span>
        </li>
      ))}
    </ul>
  )
}
