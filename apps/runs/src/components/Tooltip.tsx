// `Tooltip`, its `string` kind only, for DOM triggers (the
// record header's est. $ and the stats strip's cells). The `step` kind comes with the River
// and the `run` kind with the Index's dots; each adds its own content type here.
//
// The card is graphite, hairline-bordered, 12px mono, never takes the pointer, and sits 14px below
// and right of its anchor, held inside the window. A trigger opens it on hover and on keyboard
// focus, and Escape closes it.

import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent, MouseEvent, ReactElement } from 'react'

export interface TooltipProps {
  readonly open: boolean
  readonly anchor: { readonly x: number; readonly y: number } | null // viewport coords
  readonly content: string | null
  readonly maxWidthPx?: number // default 360
  readonly id?: string
}

const OFFSET = 14
const EDGE = 8

export function Tooltip({ open, anchor, content, maxWidthPx = 360, id }: TooltipProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ readonly left: number; readonly top: number } | null>(null)

  useLayoutEffect(() => {
    const card = ref.current
    if (!open || anchor === null || card === null) return
    const { width, height } = card.getBoundingClientRect()
    const left = Math.max(EDGE, Math.min(anchor.x + OFFSET, window.innerWidth - width - EDGE))
    const below = anchor.y + OFFSET
    const top = below + height + EDGE > window.innerHeight ? Math.max(EDGE, anchor.y - OFFSET - height) : below
    setPlace({ left, top })
  }, [open, anchor, content])

  if (!open || anchor === null || content === null) return null
  return (
    <div
      ref={ref}
      id={id}
      role="tooltip"
      data-testid="tooltip"
      className="pointer-events-none fixed z-50 rounded-md border border-rx-border bg-rx-panel px-[10px] py-[6px] font-mono text-data leading-[1.45] text-rx-fg"
      style={{ left: place?.left ?? anchor.x + OFFSET, top: place?.top ?? anchor.y + OFFSET, maxWidth: maxWidthPx, visibility: place === null ? 'hidden' : 'visible' }}
    >
      {content}
    </div>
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
    setAnchor({ x: box.left, y: box.bottom - OFFSET / 2 })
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
    card: content === null ? null : <Tooltip open={open} anchor={anchor} content={content} id={id} />,
  }
}
