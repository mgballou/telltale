// `KeyHint`. Bespoke: shadcn has no
// key cap or canvas-corner HUD chip, so this is semantic HTML on the tokens.
//
// - `inline` shows `keys` as a key cap. A clickable one (the Project top bar's `Esc`) is a framed
//   button whose accessible name is `label`.
// - `hud` and `snapBadge` float over a canvas and show `label`, or `keys` when there is no label.
//   `snapBadge` sets the text before the first " · " (the project name) in bold.
// A caller hides a hint whose target is absent by not rendering it.

import { cva } from 'class-variance-authority'

import { cn } from '@/lib/utils'

export type KeyHintVariant = 'inline' | 'hud' | 'snapBadge';

export interface KeyHintProps {
  readonly keys: string; // e.g., "Ctrl+K", "Esc", "↵ open", "zoom 3.4×"
  readonly label?: string; // e.g., "billing-api · F to snap", "scroll to zoom · F snap · Ctrl+K search"
  readonly variant?: KeyHintVariant;
  readonly clickable?: boolean; // true for TopBar "Esc" button in Project view
  readonly onClick?: () => void;
}

export const keyHintVariants = cva('inline-flex shrink-0 items-center whitespace-nowrap font-mono text-micro', {
  variants: {
    variant: {
      inline: 'h-5 rounded-sm px-1.5 py-px text-rx-dim',
      hud: 'rounded-md border border-rx-border bg-[color-mix(in_srgb,var(--rx-bg-bar)_85%,transparent)] px-2 py-1 text-rx-dim',
      snapBadge:
        'rounded-sm border border-rx-focus bg-[color-mix(in_srgb,var(--rx-bg-bar)_88%,transparent)] px-2 py-1 text-rx-fg',
    },
    clickable: {
      true: [
        'cursor-default border border-rx-border bg-rx-panel',
        'hover:border-rx-border-strong hover:text-rx-fg',
        'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
      ],
      false: '',
    },
  },
  defaultVariants: { variant: 'inline', clickable: false },
})

function snapText(text: string) {
  const split = text.indexOf(' · ')
  if (split < 0) return <span className="font-semibold">{text}</span>
  return (
    <>
      <span className="font-semibold">{text.slice(0, split)}</span>
      <span className="text-rx-dim">&nbsp;{text.slice(split + 1)}</span>
    </>
  )
}

export function KeyHint({ keys, label, variant = 'inline', clickable = false, onClick }: KeyHintProps) {
  const className = cn(keyHintVariants({ variant, clickable }))

  if (clickable) {
    const shown = variant === 'inline' ? keys : (label ?? keys)
    return (
      <button
        type="button"
        data-slot="key-hint"
        data-variant={variant}
        className={className}
        aria-label={label ?? keys}
        onClick={onClick}
      >
        {shown}
      </button>
    )
  }

  if (variant === 'inline') {
    return (
      <kbd data-slot="key-hint" data-variant={variant} className={className} title={label}>
        {keys}
      </kbd>
    )
  }

  const text = label ?? keys
  return (
    <div data-slot="key-hint" data-variant={variant} className={className} aria-hidden="true">
      {variant === 'snapBadge' ? snapText(text) : text}
    </div>
  )
}
