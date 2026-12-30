// `Tooltip`: the graphite card that floats over a Canvas dot.
// Bespoke virtual-anchor mode: a dot is not a DOM node, so Radix Tooltip, which wants a DOM
// trigger, does not fit. The card is a `position: fixed` box in a
// portal on `document.body`, placed before paint by `placeTooltip`: 14 px right of and below the
// anchor, flipped to the other side where it would leave the window, then clamped inside it.
// `pointer-events: none`, so it never takes the pointer from the canvas under it.
//
// The `run` card leads with est. $: line 1 is `costLine` then `tokensText`, both
// from lib/usage-format.ts; line 2 is title · project · model · date · wall · sub-agents · source.
// A `step` card does the same for a River dot: est. $ and tokens, then number · tool · time ·
// summary. A string is plain text. No plan reading appears.
//
// `useHoverTip` gives a DOM trigger (the record header's est. $, a stats-strip cell) the same
// card with string content: open on hover and on keyboard focus, closed by Escape, and named by
// the trigger's `aria-describedby`.

import type { CostEstimate, Duration, Instant, ToolCategory } from 'agent-logs'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent, MouseEvent, ReactElement } from 'react'
import { createPortal } from 'react-dom'

import { costText, tokensText } from '@/lib/usage-format'
import { cn } from '@/lib/utils'

export interface RunTooltipData {
  readonly kind: 'run';
  readonly costEstimate: CostEstimate;
  readonly tokensTotal: number;
  readonly tokensUnmeasured?: boolean;
  readonly title: string;
  readonly projectName: string;
  readonly primaryModel: string;
  readonly startedAt: Instant;
  readonly wallDuration: Duration;
  readonly subAgentCount: number;
  readonly sourceLabel: string;
}

export interface StepTooltipData {
  readonly kind: 'step';
  readonly sequenceIndex: number;
  readonly category: ToolCategory;
  readonly startedAt: Instant;
  readonly tokenShareTotal: number;
  readonly costShare: CostEstimate;
  readonly summary: string;
  /** True when the log gives no tokens for the step: the card says so rather than `0 tok`. */
  readonly tokensUnmeasured?: boolean;
}

export interface TooltipProps {
  readonly open: boolean;
  readonly anchor: { readonly x: number; readonly y: number } | null; // viewport coords for Canvas virtual mode
  readonly content: RunTooltipData | StepTooltipData | string | null;
  readonly maxWidthPx?: number; // default 360
  /** Set for a DOM trigger's `aria-describedby`; a card without one is hidden from assistive tech. */
  readonly id?: string;
  /** Flip left near the right edge (virtual Canvas anchors); DOM triggers clamp inside the window instead. */
  readonly flipX?: boolean;
}

/** The card's offset from the anchor (`+14px`). */
export const TOOLTIP_OFFSET_PX = 14
/** The least gap the card keeps from the window's edge. */
export const TOOLTIP_EDGE_PX = 4

export interface Placement {
  readonly x: number
  readonly y: number
}

/**
 * Where the card's top-left corner goes: 14 px right of and below the anchor (or at `anchor.x`
 * when `flipX` is false); to the left of or above it where that side would leave the window; then
 * clamped, so the card stays inside the window at every edge, even one too small to hold it beside
 * the anchor.
 */
export function placeTooltip(
  anchor: { readonly x: number; readonly y: number },
  size: { readonly width: number; readonly height: number },
  view: { readonly width: number; readonly height: number },
  offset: number = TOOLTIP_OFFSET_PX,
  edge: number = TOOLTIP_EDGE_PX,
  flipX = true,
): Placement {
  const along = (at: number, length: number, room: number, flip: boolean): number => {
    let p = flip ? at + offset : at
    if (flip && p + length > room - edge) p = at - offset - length
    return Math.max(edge, Math.min(p, room - edge - length))
  }
  return { x: along(anchor.x, size.width, view.width, flipX), y: along(anchor.y, size.height, view.height, true) }
}

const MONTH_DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })

/** `Nov 20`, in the local time zone. */
export const dayText = (at: Instant): string => MONTH_DAY.format(new Date(at))

const CLOCK = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

/** `Nov 20 22:15:00`, in the local time zone: a step's time. */
export const stepTimeText = (at: Instant): string => `${dayText(at)} ${CLOCK.format(new Date(at))}`

/** A step's tool as the card names it: a spawn reads `Sub-agent`. */
export const toolText = (category: ToolCategory): string => (category === 'Agent' ? 'Sub-agent' : category)

/** `1h 12m`, `14m`, `42s`: a run's wall time. */
export function wallText(ms: Duration): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (h > 0) return `${String(h)}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return `${String(m)}m`
  return `${String(seconds)}s`
}

export const subAgentsText = (n: number): string => `${String(n)} sub-agent${n === 1 ? '' : 's'}`

/** Line 2 of a run card, part by part; the card joins them with ` · `. */
export function runParts(run: RunTooltipData): readonly { readonly part: string; readonly text: string }[] {
  return [
    { part: 'title', text: run.title },
    { part: 'project', text: run.projectName },
    { part: 'model', text: run.primaryModel },
    { part: 'date', text: dayText(run.startedAt) },
    { part: 'wall', text: wallText(run.wallDuration) },
    { part: 'sub-agents', text: subAgentsText(run.subAgentCount) },
    { part: 'source', text: run.sourceLabel },
  ]
}

/** Line 1: est. $ in 14px medium, its note muted, then tokens. Reads as `costLine` + `tokensText`. */
function CostLead({ cost, tokens, unmeasured = false }: { readonly cost: CostEstimate; readonly tokens: number; readonly unmeasured?: boolean }) {
  const t = costText(cost)
  return (
    <div data-slot="tooltip-line-1" className="[overflow-wrap:anywhere]">
      <span data-slot="tooltip-cost" className="text-[14px] font-medium text-rx-fg">
        <span className="whitespace-nowrap">{t.lead}</span>
        {t.note !== null ? <span className="text-data font-normal text-rx-dim">{` (${t.note})`}</span> : null}
      </span>{' '}
      <span data-slot="tooltip-tokens" className="whitespace-nowrap text-rx-dim">
        {unmeasured ? 'tokens unmeasured' : tokensText(tokens)}
      </span>
    </div>
  )
}

/** The parts that are your words wrap; the short ones (`3 sub-agents`, `Nov 20`) never break inside. */
const WRAPS = new Set(['title', 'project', 'summary', 'source'])

function Parts({ parts }: { readonly parts: readonly { readonly part: string; readonly text: string }[] }) {
  return (
    <div data-slot="tooltip-line-2" className="break-words text-rx-fg">
      {parts.map((p, i) => (
        <span key={p.part}>
          {/* A no-break space before the dot, so a wrapped line ends with ` ·` and never starts with one. */}
          {i > 0 ? <span className="text-rx-dim">{'\u00a0· '}</span> : null}
          <span data-part={p.part} className={WRAPS.has(p.part) ? undefined : 'whitespace-nowrap'}>
            {p.text}
          </span>
        </span>
      ))}
    </div>
  )
}

/** The card's body without placement: the Tooltip floats it; the gallery shows it in place. */
export function TooltipCard({ content, maxWidthPx = 360, className }: { readonly content: RunTooltipData | StepTooltipData | string; readonly maxWidthPx?: number; readonly className?: string }) {
  const kind = typeof content === 'string' ? 'string' : content.kind
  return (
    <div
      data-slot="tooltip"
      data-kind={kind}
      style={{ maxWidth: maxWidthPx }}
      className={cn('w-max rounded-md border border-rx-border bg-rx-panel px-2.5 py-1.5 font-mono text-data leading-[1.45] text-rx-fg', className)}
    >
      {typeof content === 'string' ? (
        <span className="[overflow-wrap:anywhere]">{content}</span>
      ) : content.kind === 'run' ? (
        <>
          <CostLead cost={content.costEstimate} tokens={content.tokensTotal} unmeasured={content.tokensUnmeasured === true} />
          <Parts parts={runParts(content)} />
        </>
      ) : (
        <>
          <CostLead cost={content.costShare} tokens={content.tokenShareTotal} unmeasured={content.tokensUnmeasured === true} />
          <Parts
            parts={[
              { part: 'step', text: `#${String(content.sequenceIndex)}` },
              { part: 'category', text: toolText(content.category) },
              { part: 'time', text: stepTimeText(content.startedAt) },
              { part: 'summary', text: content.summary },
            ]}
          />
        </>
      )}
    </div>
  )
}

export function Tooltip({ open, anchor, content, maxWidthPx = 360, id, flipX = true }: TooltipProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const shown = open && anchor !== null && content !== null

  // Placed after layout and before paint, so the card never shows a frame in the wrong place.
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!shown || box === null) return
    const at = placeTooltip(anchor, { width: box.offsetWidth, height: box.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, TOOLTIP_OFFSET_PX, TOOLTIP_EDGE_PX, flipX)
    box.style.left = `${String(Math.round(at.x))}px`
    box.style.top = `${String(Math.round(at.y))}px`
    box.style.visibility = 'visible'
  })

  if (!shown || typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={boxRef}
      id={id}
      role="tooltip"
      aria-hidden={id === undefined ? 'true' : undefined}
      data-testid="tooltip"
      className="pointer-events-none fixed z-50"
      style={{ left: 0, top: 0, visibility: 'hidden' }}
    >
      <TooltipCard content={content} maxWidthPx={maxWidthPx} />
    </div>,
    document.body,
  )
}

/** What a DOM trigger spreads on itself, and the card to render beside it. */
export interface HoverTip {
  readonly bind: {
    readonly onMouseEnter: (event: MouseEvent<HTMLElement>) => void
    readonly onMouseLeave: () => void
    readonly onFocus: (event: FocusEvent<HTMLElement>) => void
    readonly onBlur: () => void
    readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
    readonly 'aria-describedby': string | undefined
  }
  readonly card: ReactElement | null
}

/** Opens `content` below the trigger on hover or focus. A null content gives no card. */
export function useHoverTip(content: string | null): HoverTip {
  const id = useId()
  const [anchor, setAnchor] = useState<{ readonly x: number; readonly y: number } | null>(null)
  const show = (el: HTMLElement): void => {
    const box = el.getBoundingClientRect()
    setAnchor({ x: box.left, y: box.bottom - TOOLTIP_OFFSET_PX / 2 })
  }
  const hide = (): void => {
    setAnchor(null)
  }
  const open = anchor !== null && content !== null
  return {
    bind: {
      onMouseEnter: (event) => {
        show(event.currentTarget)
      },
      onMouseLeave: hide,
      onFocus: (event) => {
        show(event.currentTarget)
      },
      onBlur: hide,
      onKeyDown: (event) => {
        if (event.key === 'Escape') hide()
      },
      'aria-describedby': open ? id : undefined,
    },
    card: content === null ? null : <Tooltip open={open} anchor={anchor} content={content} id={id} flipX={false} />,
  }
}
