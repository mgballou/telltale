// The gallery's rail sections: every Checkbox state, the Tooltip's run, step and string cards,
// and the LegendRail's states side by side. Sample names, counts and costs
// are fictional. The plan of cells lives in gallery-ids.ts.

import { dollars, duration, instant, PRICES_VERSION } from 'agent-logs'
import type { CostEstimate } from 'agent-logs'
import { useState, type ReactNode } from 'react'

import { LegendRail, swatchColorOf } from '@/components/legend-rail'
import type { LegendRailProps, ModelBucketItem, SourceGroupItem } from '@/components/legend-rail'
import { Checkbox } from '@/components/primitives/checkbox'
import { TooltipCard } from '@/components/primitives/tooltip'
import type { RunTooltipData } from '@/components/primitives/tooltip'

import { CHECKBOX_CELLS, RAIL_CELLS } from './gallery-ids'
import type { CheckboxCell, RailCell } from './gallery-ids'

function Caption({ children }: { readonly children: ReactNode }) {
  return <span className="font-mono text-micro font-normal text-rx-dim">{children}</span>
}

function CheckboxGalleryCell({ cell }: { readonly cell: CheckboxCell }) {
  const [checked, setChecked] = useState(cell.checked)
  const [mixed, setMixed] = useState(cell.indeterminate === true)
  return (
    <div className="grid grid-cols-[132px_240px] items-center">
      <Caption>{cell.caption}</Caption>
      <span data-gallery-id={cell.id} className="block">
        <Checkbox
          id={`gallery-${cell.id}`}
          checked={checked}
          indeterminate={mixed}
          disabled={cell.disabled === true}
          label={cell.label}
          {...(cell.trailingCount !== undefined ? { trailingCount: cell.trailingCount } : {})}
          {...(cell.description !== undefined ? { description: cell.description } : {})}
          onCheckedChange={(next) => {
            setMixed(false)
            setChecked(next)
          }}
        />
      </span>
    </div>
  )
}

export function CheckboxGallery() {
  return (
    <div className="flex flex-col gap-[var(--rx-space-sm)]" data-testid="gallery-checkboxes">
      {CHECKBOX_CELLS.map((cell) => (
        <CheckboxGalleryCell key={cell.id} cell={cell} />
      ))}
    </div>
  )
}

const priced = (d: number): CostEstimate => ({ kind: 'priced', dollars: dollars(d), priceTableVersion: PRICES_VERSION })
const PARTIAL: CostEstimate = {
  kind: 'unpriced',
  priceTableVersion: PRICES_VERSION,
  unpricedModels: ['gemini-4-argon'],
  why: 'no price for gemini-4-argon',
  partialDollars: dollars(41.2),
  pricedRunCount: 59,
  totalRunCount: 62,
}
const UNMEASURED: CostEstimate = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'no token usage in the log' }

const RUN: RunTooltipData = {
  kind: 'run',
  costEstimate: priced(3.2),
  tokensTotal: 4_100_000,
  title: 'Add retry to webhook sender',
  projectName: 'billing-api',
  primaryModel: 'claude-opus-5',
  startedAt: instant(Date.parse('2026-11-20T15:12:00')),
  wallDuration: duration(72 * 60_000),
  subAgentCount: 3,
  sourceLabel: 'dana-mbp',
}

const CARDS: readonly { readonly caption: string; readonly content: Parameters<typeof TooltipCard>[0]['content'] }[] = [
  { caption: 'run · priced', content: RUN },
  { caption: 'run · partial', content: { ...RUN, costEstimate: PARTIAL, title: 'Port the importer to the new queue', projectName: 'data-pipeline', primaryModel: 'gemini-4-argon', subAgentCount: 1 } },
  { caption: 'run · unmeasured', content: { ...RUN, costEstimate: UNMEASURED, tokensTotal: 840_000, title: 'Fix flaky login test', projectName: 'web-app', subAgentCount: 0, wallDuration: duration(14 * 60_000) } },
  {
    caption: 'step',
    content: { kind: 'step', sequenceIndex: 41, category: 'Edit', startedAt: instant(Date.parse('2026-11-20T15:31:00')), tokenShareTotal: 92_000, costShare: priced(0.078), summary: 'Edit src/webhooks/sender.ts' },
  },
  { caption: 'string', content: 'No price for gemini-4-argon in the dated table' },
]

const MODELS: readonly ModelBucketItem[] = (
  [
    ['claude-opus', 386],
    ['gpt-6-luna', 301],
    ['claude-sonnet', 228],
    ['gpt-6.1-sol', 99],
    ['claude-haiku', 56],
  ] as const
).map(([model, count]) => ({ model, color: swatchColorOf(model), count }))

const SOURCES: readonly SourceGroupItem[] = [
  { label: 'dana-mbp', enabled: true, runCount: 402 },
  { label: 'ci-vm-02', enabled: true, runCount: 318 },
  { label: 'team-export', enabled: true, runCount: 261 },
  { label: 'raj-desktop', enabled: true, runCount: 89 },
]

function railProps(cell: RailCell): Omit<LegendRailProps, 'onToggleSource'> {
  const sources = SOURCES.slice(0, cell.sources)
  switch (cell.id) {
    case 'rail-partial':
      return { rangeLabel: '7 DAYS', visibleCost: PARTIAL, visibleTokens: 96_400_000, modelBuckets: [...MODELS.slice(0, 2), { model: 'gemini-4-argon', color: swatchColorOf('gemini-4-argon'), count: 3 }], sourceGroups: sources }
    case 'rail-unmeasured':
      return { rangeLabel: '24 HOURS', visibleCost: UNMEASURED, visibleTokens: 840_000, modelBuckets: [{ model: 'gpt-oss-120b', color: swatchColorOf('gpt-oss-120b'), count: 1 }], sourceGroups: sources.map((s) => ({ ...s, runCount: 1, hasError: true })) }
    case 'rail-loading':
      return { rangeLabel: '30 DAYS', visibleCost: UNMEASURED, visibleTokens: 0, modelBuckets: [], sourceGroups: [], loading: true }
    case 'rail-empty':
      return { rangeLabel: 'ALL TIME', visibleCost: UNMEASURED, visibleTokens: 0, modelBuckets: [], sourceGroups: sources.map((s) => ({ ...s, enabled: false })) }
    default:
      return { rangeLabel: '30 DAYS', visibleCost: priced(1284.6), visibleTokens: 412_600_000, modelBuckets: MODELS, sourceGroups: sources }
  }
}

function RailGalleryCell({ cell }: { readonly cell: RailCell }) {
  const base = railProps(cell)
  const [off, setOff] = useState<ReadonlySet<string>>(() => new Set())
  const sourceGroups = base.sourceGroups.map((s) => ({ ...s, enabled: s.enabled && !off.has(s.label) }))
  return (
    <div className="flex flex-col gap-[var(--rx-space-xs)]">
      <Caption>{cell.caption}</Caption>
      <div data-gallery-id={cell.id} className="h-[520px] w-[220px] overflow-y-auto border border-rx-border bg-rx-bar p-[14px]">
        <LegendRail
          {...base}
          sourceGroups={sourceGroups}
          onToggleSource={(label, enabled) => {
            setOff((was) => {
              const next = new Set(was)
              if (enabled) next.delete(label)
              else next.add(label)
              return next
            })
          }}
        />
      </div>
    </div>
  )
}

export function RailGallery() {
  return (
    <div className="flex flex-col gap-[var(--rx-space-lg)]">
      <div className="flex flex-wrap items-start gap-[var(--rx-space-md)]" data-testid="gallery-tooltips">
        {CARDS.map((c) => (
          <div key={c.caption} className="flex flex-col gap-[var(--rx-space-xs)]">
            <Caption>{c.caption}</Caption>
            <TooltipCard content={c.content} />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-start gap-[var(--rx-space-sm)]" data-testid="gallery-rails">
        {RAIL_CELLS.map((cell) => (
          <RailGalleryCell key={cell.id} cell={cell} />
        ))}
      </div>
    </div>
  )
}
