// `LegendRail`: the Index's left rail. It sums what is
// visible, from `getIndexView`, in four sections split by hairlines:
//
//   EST. $ · 30 DAYS          est. $ leads; no plan reading
//   $1,284.60                 26px mono; `$41.20+` with a muted `3 unpriced`, or `est. —`
//   412.6M tok
//   ──────────
//   MODEL                     a 9px swatch per family, right-aligned counts
//   ──────────
//   SIZE = tokens             horizontal: 10K, 100K, 1M, 10M, never a list
//   ──────────
//   SOURCE                    Checkbox rows, gray text, no colored dots
//
// One formatter (lib/usage-format.ts) writes every est. $ and
// token figure, so the rail reads as the tooltip and the record header do.

import type { CostEstimate } from 'agent-logs'
import { useId } from 'react'
import type { ReactNode } from 'react'

import { Checkbox, countText } from '@/components/primitives/checkbox'
import { costText, TOKENS_UNMEASURED, tokensText } from '@/lib/usage-format'
import { cn } from '@/lib/utils'

import type { IndexView, TimeRangeKey } from '../reader/api'
import { SWATCH_TOKEN, modelSwatchOf } from '../tokens/model-swatch'

export interface ModelBucketItem {
  readonly model: string; // Run.primaryModel
  readonly color: string; // a model swatch token
  readonly count: number; // visible count in active range & sources
}

export interface SourceGroupItem {
  readonly label: string; // Source.label (grouped across Claude & Codex rows sharing a label)
  readonly enabled: boolean;
  readonly runCount: number; // runs in active range for this label
  readonly hasError?: boolean;
}

export interface LegendRailProps {
  readonly rangeLabel: string; // e.g., "30 DAYS", "7 DAYS", "24 HOURS", "ALL TIME"
  readonly visibleCost: CostEstimate; // IndexView.visibleCostEstimate
  readonly visibleTokens: number; // IndexView.visibleTokens
  readonly modelBuckets: readonly ModelBucketItem[];
  readonly sourceGroups: readonly SourceGroupItem[];
  readonly loading?: boolean;
  readonly onToggleSource: (label: string, enabled: boolean) => void;
}

const RANGE_LABELS: Readonly<Record<TimeRangeKey, string>> = { '24h': '24 HOURS', '7d': '7 DAYS', '30d': '30 DAYS', all: 'ALL TIME' }

export const rangeLabelOf = (range: TimeRangeKey): string => RANGE_LABELS[range]

/** A family's swatch as a CSS color: the token itself, so the rail and the canvas read one value. */
export const swatchColorOf = (family: string): string => `var(${SWATCH_TOKEN[modelSwatchOf(family)]})`

/**
 * The rail's items from a reply. A family is `modelFamilyOf(primaryModel)`, as the dots and the
 * day strip group them. Reflect unchecked labels while the next reply is in flight.
 */
export function railItemsOf(view: IndexView, unchecked: ReadonlySet<string>): { readonly models: ModelBucketItem[]; readonly sources: SourceGroupItem[] } {
  return {
    models: view.modelBuckets.map((b) => ({ model: b.family, color: swatchColorOf(b.family), count: b.runCount })),
    sources: view.sourceGroups.map((g) => ({ label: g.label, enabled: g.enabled && !unchecked.has(g.label), runCount: g.runCount, hasError: g.status === 'error' })),
  }
}

/** The four SIZE samples and their dot diameters: `1.1 + 1.15 * log10(t / 1e4)`. */
export const SIZE_SAMPLES: readonly { readonly label: string; readonly tokens: number; readonly diameterPx: number }[] = [
  { label: '10K', tokens: 1e4 },
  { label: '100K', tokens: 1e5 },
  { label: '1M', tokens: 1e6 },
  { label: '10M', tokens: 1e7 },
].map((s) => ({ ...s, diameterPx: Math.round(2 * (1.1 + 1.15 * Math.log10(s.tokens / 1e4)) * 1.6 * 10) / 10 }))

/** The SIZE key's neutral sample gray, which no token names. */
const SIZE_DOT = '#9AA1AD'

function Section({ id, title, first = false, children }: { readonly id: string; readonly title: ReactNode; readonly first?: boolean; readonly children: ReactNode }) {
  return (
    <section data-testid={id} className={cn('flex flex-col', !first && 'mt-[14px] border-t border-rx-border pt-[14px]')}>
      <h3 className="m-0 mb-2 font-mono text-micro tracking-[0.08em] text-rx-dim">{title}</h3>
      {children}
    </section>
  )
}

export function LegendRail({ rangeLabel, visibleCost, visibleTokens, modelBuckets, sourceGroups, loading = false, onToggleSource }: LegendRailProps) {
  // Empty: nothing visible in range reads `$0.00` and `0 tok`, not `est. —`.
  const empty = !loading && modelBuckets.every((m) => m.count === 0)
  const cost = costText(visibleCost)
  const hero = loading ? '—' : empty ? '$0.00' : cost.value
  const note = loading || empty ? null : cost.note
  const unmeasured = !empty && visibleTokens === 0 && visibleCost.kind === 'unmeasured'
  const tokens = loading ? '—' : unmeasured ? TOKENS_UNMEASURED : tokensText(empty ? 0 : visibleTokens)
  const idBase = useId()

  return (
    <div className="flex flex-col font-mono text-data text-rx-fg" data-state={loading ? 'loading' : empty ? 'empty' : cost.kind}>
      <Section id="rail-usage" title={`EST. $ · ${rangeLabel}`} first>
        <div data-testid="rail-cost" className="text-[26px] leading-[1.1] font-medium tracking-[-0.01em] text-rx-fg tabular-nums">
          {hero}
        </div>
        {note !== null ? (
          <div data-testid="rail-cost-note" className="mt-0.5 text-rx-dim">
            ({note})
          </div>
        ) : null}
        {/* Fully unmeasured: tokens are the one figure left, so they read in full color. */}
        <div data-testid="rail-tokens" className={cn('mt-0.5 tabular-nums', cost.kind === 'none' && !loading && !empty ? 'text-rx-fg' : 'text-rx-dim')}>
          {tokens}
        </div>
      </Section>

      <Section id="rail-models" title="MODEL">
        <ul className="m-0 flex list-none flex-col p-0">
          {modelBuckets.map((m) => (
            <li key={m.model} data-testid="rail-model" className="flex h-6 min-w-0 items-center gap-[var(--rx-space-sm)]">
              <span data-slot="swatch" aria-hidden="true" className="size-[9px] shrink-0 rounded-full" style={{ backgroundColor: m.color }} />
              <span data-slot="name" className="truncate">
                {m.model}
              </span>
              <span data-slot="count" className="ml-auto pl-[var(--rx-space-sm)] tabular-nums">
                {loading ? '—' : countText(m.count)}
              </span>
            </li>
          ))}
        </ul>
      </Section>

      <Section id="rail-size" title="SIZE = tokens">
        <div className="flex gap-[14px]" aria-label="Dot size is tokens: 10K, 100K, 1M, 10M">
          {SIZE_SAMPLES.map((s) => (
            <span key={s.label} data-testid="rail-size-sample" className="flex flex-col items-center gap-1 text-rx-dim">
              {/* Centered on one line. */}
              <span aria-hidden="true" className="flex h-4 items-center">
                <span className="block rounded-full" style={{ width: s.diameterPx, height: s.diameterPx, backgroundColor: SIZE_DOT }} />
              </span>
              <span>{s.label}</span>
            </span>
          ))}
        </div>
      </Section>

      <Section id="rail-sources" title="SOURCE">
        <ul className="m-0 flex list-none flex-col p-0">
          {sourceGroups.map((g, i) => (
            <li key={g.label} data-testid="rail-source" data-enabled={g.enabled ? 'true' : 'false'} className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 flex-1">
                <Checkbox
                  id={`${idBase}-source-${String(i)}`}
                  checked={g.enabled}
                  label={g.label}
                  trailingCount={g.runCount}
                  onCheckedChange={(next) => {
                    onToggleSource(g.label, next)
                  }}
                />
              </span>
              {g.hasError === true ? (
                <span data-slot="error" className="text-[var(--rx-bad)]" title="Every folder under this label reports an error">
                  !
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  )
}
