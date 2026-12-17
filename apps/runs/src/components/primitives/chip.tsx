// `Chip`: a filter pill. Bespoke on the tokens, as `Badge` is: panel fill, hairline border, mono
// text, 22 px tall. A removable chip ends in `×`; the chip's button takes Backspace and Delete as
// a remove too, so a keyboard user can clear a filter without reaching for the `×`.

import type { KeyboardEvent } from 'react'

import { cn } from '@/lib/utils'

export interface ChipProps {
  readonly label: string
  /** The full text when `label` is shortened, as a native tooltip. */
  readonly title?: string | undefined
  readonly removable?: boolean
  readonly onRemove?: () => void
  /** Makes the label a button: an action pill. */
  readonly onClick?: () => void
}

export function Chip({ label, title, removable = false, onRemove, onClick }: ChipProps) {
  const remove = removable && onRemove !== undefined ? onRemove : undefined
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (remove !== undefined && (event.key === 'Backspace' || event.key === 'Delete')) {
      event.preventDefault()
      remove()
    }
  }
  return (
    <span
      data-slot="chip"
      title={title}
      className="inline-flex h-[22px] max-w-[360px] shrink-0 items-center gap-1.5 rounded-sm border border-rx-border bg-rx-panel pl-2 font-mono text-micro whitespace-nowrap text-rx-fg"
    >
      {onClick === undefined ? (
        <span className={cn('truncate', remove === undefined && 'pr-2')}>{label}</span>
      ) : (
        <button
          type="button"
          className="h-full cursor-default truncate rounded-sm pr-2 hover:text-rx-focus focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus"
          onClick={onClick}
        >
          {label}
        </button>
      )}
      {remove !== undefined ? (
        <button
          type="button"
          data-slot="chip-remove"
          aria-label={`Remove ${label}`}
          className={cn(
            'inline-flex h-full cursor-default items-center rounded-r-sm px-1.5 text-rx-dim hover:bg-rx-hover hover:text-rx-fg',
            'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
          )}
          onClick={remove}
          onKeyDown={onKeyDown}
        >
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
    </span>
  )
}
