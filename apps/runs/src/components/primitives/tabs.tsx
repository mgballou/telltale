// `Tabs`.
// Added with `shadcn add tabs` (shadcn 4.23.1, new-york; Radix Tabs underneath), then restyled
// flat: a 2px `--rx-fg` underline on the selected tab and no pill background. Radix gives the
// WAI-ARIA tablist, roving focus, Left/Right, Home/End and `aria-selected`. Selection follows focus.
//
// It is a switcher: the caller renders the panel body for `value`, so there are no tab panels here.

import { cva } from 'class-variance-authority'
import { Tabs as TabsPrimitive } from 'radix-ui'
import { Fragment } from 'react'

import { cn } from '@/lib/utils'

export interface TabItem<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface TabsProps<T extends string> {
  readonly value: T;
  readonly items: readonly TabItem<T>[];
  readonly variant?: 'topbar' | 'drawer' | 'inline';
  readonly ariaLabel: string;
  readonly onValueChange: (next: T) => void;
}

type TabsVariant = NonNullable<TabsProps<string>['variant']>

const tabsListVariants = cva('flex items-stretch', {
  variants: {
    variant: {
      topbar: 'h-11 gap-[14px]',
      drawer: 'h-9 w-full gap-0 border-b border-rx-border',
      inline: 'h-[22px] items-center gap-[var(--rx-space-sm)]',
    },
  },
  defaultVariants: { variant: 'topbar' },
})

const tabsTriggerVariants = cva(
  [
    'relative inline-flex cursor-default items-center rounded-sm whitespace-nowrap text-rx-dim select-none',
    'hover:text-rx-fg',
    'data-[state=active]:text-rx-fg',
    'after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-transparent data-[state=active]:after:bg-rx-fg',
    'data-[disabled]:pointer-events-none data-[disabled]:text-rx-muted',
    'focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-rx-focus',
  ],
  {
    variants: {
      variant: {
        topbar: 'h-11 px-1 font-mono text-data',
        drawer: 'h-9 px-[var(--rx-space-md)] font-sans text-body font-medium',
        inline: 'h-[22px] px-0.5 font-mono text-data',
      },
    },
    defaultVariants: { variant: 'topbar' },
  },
)

export function Tabs<T extends string>({ value, items, variant = 'topbar', ariaLabel, onValueChange }: TabsProps<T>) {
  const v: TabsVariant = variant
  const select = (next: string) => {
    const item = items.find((i) => i.value === next)
    if (item !== undefined && item.value !== value) onValueChange(item.value)
  }

  return (
    <TabsPrimitive.Root value={value} onValueChange={select} activationMode="automatic" data-slot="tabs" data-variant={v}>
      <TabsPrimitive.List aria-label={ariaLabel} className={cn(tabsListVariants({ variant: v }))} data-slot="tabs-list">
        {items.map((item, i) => (
          <Fragment key={item.value}>
            {v === 'inline' && i > 0 ? (
              <span aria-hidden="true" className="font-mono text-data text-rx-muted select-none">
                |
              </span>
            ) : null}
            <TabsPrimitive.Trigger
              value={item.value}
              disabled={item.disabled === true}
              className={cn(tabsTriggerVariants({ variant: v }))}
              data-slot="tabs-trigger"
            >
              {item.label}
            </TabsPrimitive.Trigger>
          </Fragment>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  )
}
