// `Select`: a compact dropdown for a short list of options, such as the trend charts' `split by`.
// shadcn's Select shape over Radix Select, restyled flat: panel fill, one hairline, no shadow.
// Radix gives the combobox and listbox roles, the arrow keys, Enter and Escape.

import { Select as SelectPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'

export interface SelectOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly disabled?: boolean
}

export interface SelectProps<T extends string> {
  readonly value: T
  readonly options: readonly SelectOption<T>[]
  /** Muted text before the value, inside the trigger: `split by:`. */
  readonly prefixLabel?: string
  readonly disabled?: boolean
  readonly ariaLabel: string
  readonly onValueChange: (next: T) => void
}

export function Select<T extends string>({ value, options, prefixLabel, disabled = false, ariaLabel, onValueChange }: SelectProps<T>) {
  const select = (next: string): void => {
    const option = options.find((o) => o.value === next)
    if (option !== undefined && option.value !== value) onValueChange(option.value)
  }
  return (
    <SelectPrimitive.Root value={value} disabled={disabled} onValueChange={select}>
      <SelectPrimitive.Trigger
        aria-label={ariaLabel}
        data-slot="select-trigger"
        className={cn(
          'inline-flex h-6 cursor-default items-center gap-1.5 rounded-sm border border-rx-border bg-rx-panel px-2 font-mono text-data whitespace-nowrap text-rx-fg select-none',
          'hover:border-rx-border-strong data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
          'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-rx-focus',
        )}
      >
        {prefixLabel === undefined ? null : <span className="text-rx-dim">{prefixLabel}</span>}
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon asChild>
          <svg aria-hidden="true" width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor"><path d="m1 1 4 4 4-4" /></svg>
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          align="end"
          sideOffset={4}
          collisionPadding={8}
          data-slot="select-content"
          className="z-50 min-w-[var(--radix-select-trigger-width)] rounded-sm border border-rx-border bg-rx-panel font-mono text-data text-rx-dim"
        >
          <SelectPrimitive.Viewport className="p-1">
            {options.map((option) => (
              <SelectPrimitive.Item
                key={option.value}
                value={option.value}
                disabled={option.disabled === true}
                className={cn(
                  'flex h-6 cursor-default items-center justify-between gap-3 rounded-sm px-2 outline-none select-none',
                  'data-[highlighted]:bg-rx-hover data-[state=checked]:text-rx-fg data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
                )}
              >
                <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                <SelectPrimitive.ItemIndicator>
                  <svg aria-hidden="true" width="10" height="8" viewBox="0 0 10 8" fill="none" stroke="currentColor"><path d="m1 4 3 3 5-6" /></svg>
                </SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  )
}
