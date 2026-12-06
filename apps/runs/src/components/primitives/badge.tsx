// `Badge`.
// Added with `shadcn add badge` (shadcn 4.23.1, new-york), then restyled with tokens only.
// It renders the inline status text of SourcesTable: mono, tabular, no frame and no padding.
// The props carry no switch for the framed form, so that form waits for a caller that needs it.

import { cva } from 'class-variance-authority'

import { cn } from '@/lib/utils'

export type BadgeTone = 'neutral' | 'ok' | 'warning' | 'error' | 'good';

export interface BadgeProps {
  readonly label: string;
  readonly tone?: BadgeTone;
  readonly detailTooltip?: string;
}

export const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center whitespace-nowrap font-mono text-data leading-[1.3] tabular-nums',
  {
    variants: {
      tone: {
        neutral: 'text-rx-dim',
        ok: 'text-rx-fg',
        warning: 'text-warn',
        error: 'text-bad',
        good: 'text-good',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
)

export function Badge({ label, tone = 'neutral', detailTooltip }: BadgeProps) {
  // The detail shows as the native title until a hover card is built.
  return (
    <span data-slot="badge" data-tone={tone} className={cn(badgeVariants({ tone }))} title={detailTooltip}>
      {label}
    </span>
  )
}
