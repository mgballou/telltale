// `Input`.
// Added with `shadcn add input` (shadcn 4.23.1, new-york), then restyled with tokens only: input
// fill, hairline border, mono text, no shadow. `onChange` hands back the new string.

import { cva } from 'class-variance-authority'
import type { KeyboardEvent } from 'react'

import { cn } from '@/lib/utils'

export interface InputProps {
  readonly id?: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly size?: 'sm' | 'md'; // 'sm' (24px) for inline SourcesTable label edit; 'md' (28px-32px) for StoragePanel & SearchPalette
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly autoFocus?: boolean;
  readonly ariaLabel: string;
  readonly ariaDescribedBy?: string;
  readonly onChange: (next: string) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onBlur?: () => void;
}

export const inputVariants = cva(
  [
    'w-full min-w-0 border border-rx-border bg-rx-input font-mono text-data text-rx-fg',
    'placeholder:text-rx-dim selection:bg-rx-border-strong',
    'hover:border-rx-border-strong',
    'outline-none focus:border-rx-focus focus:outline-none',
    'disabled:pointer-events-none disabled:opacity-45',
    'aria-invalid:border-bad',
  ],
  {
    variants: {
      size: {
        sm: 'h-6 rounded-sm px-[var(--rx-space-sm)]',
        md: 'h-7 rounded-md px-2.5',
      },
    },
    defaultVariants: { size: 'md' },
  },
)

export function Input({
  id,
  value,
  placeholder,
  size = 'md',
  disabled = false,
  invalid = false,
  autoFocus = false,
  ariaLabel,
  ariaDescribedBy,
  onChange,
  onKeyDown,
  onBlur,
}: InputProps) {
  return (
    <input
      type="text"
      data-slot="input"
      data-size={size}
      id={id}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      autoFocus={autoFocus}
      spellCheck={false}
      autoComplete="off"
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      aria-invalid={invalid || undefined}
      className={cn(inputVariants({ size }))}
      onChange={(event) => {
        onChange(event.target.value)
      }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    />
  )
}
