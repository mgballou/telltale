// `Checkbox`.
// shadcn's `Checkbox` (new-york; Radix Checkbox underneath), restyled flat with tokens only: a 14px
// box, 3px corners, a hairline `--rx-border-strong` outline and a crisp `--rx-fg` check. Radix gives
// `role="checkbox"`, `aria-checked` (with `mixed`) and Space to toggle. A native `<label>` wraps the
// box, so a click on the label or the count toggles it too.
//
// Two rows use it: the rail's SOURCE rows (label and a right-aligned count) and the storage
// setting (label and a description). An unchecked box dims its label and count to `--rx-fg-dim`.

import { Checkbox as CheckboxPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'

export interface CheckboxProps {
  readonly id: string;
  readonly checked: boolean;
  readonly indeterminate?: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly description?: string; // e.g., StoragePanel retention warning
  readonly trailingCount?: number; // e.g., IndexView.sourceGroups[i].runCount
  readonly onCheckedChange: (checked: boolean) => void;
}

/** A count as the rail writes it: `1,070`. */
export const countText = (n: number): string => n.toLocaleString('en-US')

const BOX = [
  'inline-flex size-[14px] shrink-0 cursor-default items-center justify-center rounded-[3px] p-0',
  'border border-rx-border-strong bg-rx-bar text-rx-fg',
  'data-[state=checked]:bg-rx-panel data-[state=indeterminate]:bg-rx-panel',
  'hover:border-rx-dim',
  'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
  'disabled:pointer-events-none',
]

function Mark({ indeterminate }: { readonly indeterminate: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="block">
      {indeterminate ? (
        <path d="M2 5h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
      ) : (
        <path d="M1.8 5.2 4 7.4 8.2 2.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      )}
    </svg>
  )
}

export function Checkbox({ id, checked, indeterminate = false, disabled = false, label, description, trailingCount, onCheckedChange }: CheckboxProps) {
  const on = checked || indeterminate
  return (
    <label
      htmlFor={id}
      data-slot="checkbox-row"
      data-checked={on ? 'true' : 'false'}
      aria-disabled={disabled ? 'true' : undefined}
      className={cn(
        'group flex min-h-6 min-w-0 cursor-default items-center gap-[var(--rx-space-sm)] font-mono text-data tabular-nums select-none',
        on ? 'text-rx-fg' : 'text-rx-dim',
        disabled && 'opacity-45',
      )}
    >
      <CheckboxPrimitive.Root
        id={id}
        data-slot="checkbox"
        aria-labelledby={`${id}-label`}
        checked={indeterminate ? 'indeterminate' : checked}
        disabled={disabled}
        aria-disabled={disabled ? 'true' : undefined}
        className={cn(BOX)}
        onCheckedChange={(next) => {
          onCheckedChange(next === true)
        }}
      >
        <CheckboxPrimitive.Indicator className="flex items-center justify-center">
          <Mark indeterminate={indeterminate} />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <span className="flex min-w-0 flex-col">
        <span id={`${id}-label`} data-slot="checkbox-label" className="truncate group-hover:text-rx-fg">
          {label}
        </span>
        {description !== undefined ? (
          <span data-slot="checkbox-description" className="text-micro font-normal text-rx-dim">
            {description}
          </span>
        ) : null}
      </span>
      {trailingCount !== undefined ? (
        <span data-slot="checkbox-count" className={cn('ml-auto pl-[var(--rx-space-sm)]', trailingCount === 0 && 'text-rx-dim')}>
          {countText(trailingCount)}
        </span>
      ) : null}
    </label>
  )
}
