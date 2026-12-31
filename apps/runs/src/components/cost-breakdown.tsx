import type { CostBreakdown, CostEstimate, CostKind, CostLinePart, UsageMeasurement } from 'agent-logs'
import { knownDollars } from 'agent-logs'
import type { ReactNode } from 'react'

import { dollarsText, tokensExact, tokensText } from '@/lib/usage-format'

const KIND_LABEL: Record<CostKind, string> = {
  input: 'Fresh input',
  cacheRead: 'Cache reads',
  cacheWrite: 'Cache writes',
  output: 'Output',
  webSearch: 'Web search fees',
}

export interface CostRow {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly tokens: number | null | Extract<UsageMeasurement, { kind: 'unmeasured' }>
  readonly dollars?: number
  readonly unpriced?: boolean
  readonly reason?: string
  readonly onSelect?: () => void
}

export function costRow(cost: CostEstimate): Pick<CostRow, 'dollars' | 'unpriced' | 'reason'> {
  const amount = knownDollars(cost)
  return {
    ...(amount === undefined ? {} : { dollars: amount }),
    ...(cost.kind === 'priced' ? {} : { reason: cost.why }),
    ...(cost.kind === 'unpriced' ? { unpriced: true } : {}),
  }
}

/** Round only for display. Assign spare cents to the largest fractional remainders. */
export function roundedCosts(rows: readonly CostRow[], total = rows.reduce((sum, row) => sum + (row.dollars ?? 0), 0)): ReadonlyMap<string, string> {
  const digits = total > 0 && Math.round(total * 1000) < 100 ? 3 : 2
  const scale = 10 ** digits
  const parts = rows.flatMap(({ id, dollars }) => dollars === undefined ? [] : [{ id, units: dollars * scale }])
  const whole = parts.map(({ id, units }) => ({ id, units, floor: Math.floor(units), remainder: units % 1 }))
  const displayedTotal = Number(total.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: digits }))
  const spare = Math.round(displayedTotal * scale) - whole.reduce((sum, row) => sum + row.floor, 0)
  whole.sort((a, b) => b.remainder - a.remainder)
  return new Map(whole.map(({ id, units, floor }, i) => {
    const value = (floor + (i < spare ? 1 : 0)) / scale
    if (value === 0 && units > 0 && units / scale < 0.0005) return [id, '<$0.001']
    return [id, value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits })]
  }))
}

export function CostRows({ title, rows, total, description }: {
  readonly title: string
  readonly rows: readonly CostRow[]
  readonly total?: number | undefined
  readonly description?: string
}) {
  const shown = total === undefined ? null : roundedCosts(rows, total)
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="mb-1 font-mono text-data text-rx-dim">{title}</h3>
      {description === undefined ? null : <p className="mb-1 text-data text-rx-dim">{description}</p>}
      {rows.length === 0 ? <p className="text-data text-rx-dim">No priced entries</p> : (
        <ul className="grid grid-cols-[minmax(0,1fr)_max-content_max-content] gap-x-2 divide-y divide-rx-border border-y border-rx-border">
          {rows.map((row) => {
            const amount = shown?.get(row.id) ?? (row.dollars === undefined ? undefined : dollarsText(row.dollars))
            return (
              <li key={row.id} className="col-span-full grid grid-cols-subgrid items-baseline px-1 py-1.5 text-data">
                {row.onSelect === undefined
                  ? <span data-slot="cost-label" className="break-words">{row.label}</span>
                  : (
                    <button type="button" onClick={row.onSelect} title={row.detail === undefined ? undefined : row.label} className="min-w-0 text-left">
                      <span data-slot="cost-label" className={`${row.detail === undefined ? 'break-words' : 'block truncate'} underline decoration-rx-dim underline-offset-2 hover:decoration-current`}>{row.label}</span>
                      {row.detail === undefined ? null : <span className="block font-mono text-micro text-rx-dim">{row.detail}</span>}
                    </button>
                  )}
                <span className="text-right font-mono tabular-nums" title={row.reason ?? (row.dollars === undefined ? undefined : `Est. ${row.dollars.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 })}`)}>
                  {amount === undefined ? 'Est. —' : `Est. ${amount}${row.unpriced === true ? '+' : ''}`}
                  {amount === undefined && (row.unpriced === true || row.reason !== undefined)
                    ? <span className="ml-1 text-rx-dim">{row.unpriced === true ? 'unpriced' : 'unmeasured'}</span>
                    : null}
                </span>
                <span className="text-right font-mono text-rx-dim tabular-nums" title={typeof row.tokens === 'number' ? tokensExact(row.tokens) : row.tokens?.why}>
                  {typeof row.tokens === 'number' ? tokensText(row.tokens) : '—'}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

const costOrder = (a: CostLinePart, b: CostLinePart): number => (b.dollars ?? -1) - (a.dollars ?? -1) || a.key.localeCompare(b.key)

export function CostMix({ breakdown, total, drilldown }: {
  readonly breakdown: CostBreakdown
  readonly total: CostEstimate
  readonly drilldown?: ReactNode
}) {
  const largest = [...breakdown.byKind].sort(costOrder)[0]
  const dollars = knownDollars(total)
  const percent = largest?.dollars !== undefined && dollars !== undefined && dollars > 0
    ? Math.round(100 * largest.dollars / dollars)
    : 0
  const rowOf = (part: CostLinePart, label: string, tokens: number | null): CostRow => ({ ...part, id: part.key, label, tokens })

  const kinds = breakdown.byKind.length === 0 ? null : (
    <CostRows title="By usage kind" total={dollars} rows={breakdown.byKind.map((part) => rowOf(part, KIND_LABEL[part.key], part.key === 'webSearch' ? null : part.tokens))} />
  )
  const models = breakdown.byModel.length === 0 ? null : (
    <CostRows title="Cost by model" total={dollars} rows={[...breakdown.byModel].sort(costOrder).map((part) => rowOf(part, part.key, part.tokens))} />
  )

  return (
    <>
      {largest !== undefined && percent > 0 ? (
        <p className="text-data">{KIND_LABEL[largest.key]} accounted for {percent}% of the {total.kind === 'priced' ? 'estimated' : 'known'} cost.</p>
      ) : null}
      {total.kind === 'priced' ? null : <p className="break-words text-data text-rx-dim">{total.why}.</p>}
      {kinds === null ? drilldown : (
        <div className="grid gap-4 @[31rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <div className={drilldown === undefined ? undefined : "order-last @[31rem]:order-first"}>{kinds}</div>
          {drilldown ?? models}
        </div>
      )}
      {drilldown === undefined ? null : models}
    </>
  )
}
