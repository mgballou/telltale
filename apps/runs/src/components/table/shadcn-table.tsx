// The shadcn/ui table parts, restyled to tokens.
// Source: shadcn/ui `table` (new-york, Tailwind v4 registry: apps/v4/registry/new-york-v4/ui/table.tsx),
// ported by hand rather than through `shadcn add`, which writes into
// components/primitives and once imported `cn` from the wrong npm package (see primitives/README.md).
// Kept: one element per part and the `data-slot` names. Changed: shadcn's container div is dropped
// (Table owns its scroll viewport), and the stock `text-sm`, `h-10`, `p-2` and `hover:bg-muted/50`
// give way to the Table's sizes and tokens. Hover and selection are set by Table, not here.

import type { ComponentProps } from 'react'

import { cn } from '@/lib/utils'

export function ShadcnTable({ className, ...props }: ComponentProps<'table'>) {
  return (
    <table
      data-slot="table"
      className={cn('w-full table-fixed border-separate border-spacing-0 font-mono text-data tabular-nums text-rx-fg', className)}
      {...props}
    />
  )
}

export function TableHeader({ className, ...props }: ComponentProps<'thead'>) {
  return <thead data-slot="table-header" className={cn(className)} {...props} />
}

export function TableBody({ className, ...props }: ComponentProps<'tbody'>) {
  return <tbody data-slot="table-body" className={cn(className)} {...props} />
}

export function TableRow({ className, ...props }: ComponentProps<'tr'>) {
  return <tr data-slot="table-row" className={cn(className)} {...props} />
}

/** A sticky header cell: bar fill, dim label, 28px tall, hairline below. */
export function TableHead({ className, ...props }: ComponentProps<'th'>) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        'sticky top-0 z-[1] h-[28px] border-b border-rx-border bg-rx-bar px-[10px] py-0 text-left align-middle font-mono text-micro whitespace-nowrap text-rx-dim',
        className,
      )}
      {...props}
    />
  )
}

/** A data cell: 5px by 10px padding, one line unless its content wraps itself. */
export function TableCell({ className, ...props }: ComponentProps<'td'>) {
  return (
    <td
      data-slot="table-cell"
      className={cn('h-[30px] overflow-hidden border-b border-rx-border px-[10px] py-[5px] align-middle text-ellipsis whitespace-nowrap', className)}
      {...props}
    />
  )
}
