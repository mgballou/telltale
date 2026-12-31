// `Button`.
// Added with `shadcn add button` (shadcn 4.23.1, new-york), then restyled flat graphite with
// tokens only: dark fill, hairline border, never solid white.

import { cva } from 'class-variance-authority'
import type { ReactNode } from 'react'

import { cn } from '@/lib/utils'

export type ButtonVariant = 'default' | 'ghost' | 'icon' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly active?: boolean; // e.g., active Sources route or active play state
  readonly ariaLabel?: string;
  readonly leadingIcon?: string;
  /** Names the button, so the shell can give it focus again on the way back to its screen. */
  readonly focusKey?: string;
  readonly trailingCount?: number; // e.g., SourcesView.sourceLabelCount -> "Sources (4)"
  readonly onClick: () => void;
  readonly children?: ReactNode;
}

export const buttonVariants = cva(
  [
    'inline-flex shrink-0 cursor-default items-center justify-center gap-[var(--rx-space-sm)] whitespace-nowrap select-none',
    'border border-rx-border font-mono text-data leading-none text-rx-fg tabular-nums',
    'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
    'hover:border-rx-border-strong hover:bg-rx-hover',
    'data-[active=true]:border-rx-fg',
    'data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-45',
  ],
  {
    variants: {
      variant: {
        default: 'bg-rx-panel',
        ghost: 'bg-transparent',
        icon: 'bg-rx-panel px-0',
        danger: 'bg-rx-panel hover:border-bad hover:text-bad',
      },
      size: {
        md: 'h-7 rounded-md px-[var(--rx-space-md)]',
        sm: 'h-[22px] rounded-sm px-[var(--rx-space-sm)]',
      },
    },
    compoundVariants: [
      { variant: 'icon', size: 'md', class: 'w-7 px-0' },
      { variant: 'icon', size: 'sm', class: 'w-[22px] px-0' },
    ],
    defaultVariants: { variant: 'default', size: 'md' },
  },
)

/** The loading glyph: a hairline ring that turns while the action runs. */
function Spinner() {
  return (
    <span
      aria-hidden="true"
      data-slot="button-spinner"
      className="inline-block size-[10px] animate-spin rounded-full border border-rx-dim border-t-transparent"
    />
  )
}

export function Button({
  variant = 'default',
  size = 'md',
  disabled = false,
  loading = false,
  active = false,
  ariaLabel,
  leadingIcon,
  trailingCount,
  focusKey,
  onClick,
  children,
}: ButtonProps) {
  // An icon button has room for one glyph, so while loading the spinner takes the glyph's place.
  let lead: ReactNode = null
  if (loading) lead = <Spinner />
  else if (leadingIcon !== undefined) lead = <span aria-hidden="true">{leadingIcon}</span>

  return (
    <button
      type="button"
      data-slot="button"
      data-variant={variant}
      data-size={size}
      data-active={active}
      data-disabled={disabled}
      className={cn(buttonVariants({ variant, size }))}
      data-focus-key={focusKey}
      disabled={disabled}
      // Not `disabled` while loading: that would take focus from the button the person just pressed.
      aria-disabled={loading || undefined}
      aria-busy={loading || undefined}
      aria-label={ariaLabel}
      onClick={loading ? undefined : onClick}
    >
      {lead}
      {loading && variant === 'icon' ? null : children}
      {trailingCount !== undefined ? ` (${String(trailingCount)})` : null}
    </button>
  )
}
