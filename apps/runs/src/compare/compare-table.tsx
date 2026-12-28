import { instant } from 'agent-logs'
import type { CostEstimate } from 'agent-logs'

import { ShadcnTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/table/shadcn-table'
import type { CompareMetric, CompareView, DateRangeValue, PeriodSummary } from '../reader/api'
import { dateLabel } from './dates'
import { isUnmeasured, Sparkline } from './sparkline'
import type { SparklinePoint } from './sparkline'

const labels = {
  runs: 'runs',
  tokens: 'tokens',
  active: 'active',
  costEstimate: 'est. $',
  waitedOnYou: 'waited on you',
}

function hours(ms: number): string {
  const h = ms / 3_600_000
  if (h > 0 && h < 0.05) return '<0.1h'
  return String(Number(h.toFixed(h < 10 ? 1 : 0))) + 'h'
}

function dollars(n: number): string {
  if (n > 0 && n < 0.01) return 'Est. <$0.01'
  return 'Est. $' + n.toFixed(n < 100 ? 2 : 0)
}

function costText(cost: CostEstimate): string {
  if (cost.kind === 'priced') return dollars(cost.dollars)
  if (cost.kind === 'unmeasured') return 'unmeasured'
  if (cost.partialDollars === undefined) return `Est. — (${cost.why})`
  const missing = cost.totalRunCount !== undefined && cost.pricedRunCount !== undefined
    ? String(cost.totalRunCount - cost.pricedRunCount) + ' ' : ''
  return dollars(cost.partialDollars) + '+ (' + missing + 'unpriced)'
}

function figure(metric: CompareMetric, summary: PeriodSummary, period: DateRangeValue) {
  const { runCount, tokensTotal, activeDuration, costEstimate, waitCount, totalWaitDuration } = summary
  switch (metric.key) {
    case 'runs':
      return { text: runCount.toLocaleString('en-US'), measured: runCount > 0 }
    case 'tokens': {
      // The summary keeps known tokens even if a day was missing usage.
      const missing = metric.dailySparkline.some(p => p.date >= period.start && p.date < period.end && p.value === null)
      const known = tokensTotal.toLocaleString('en-US')
      return { text: missing ? (tokensTotal ? known + '+' : 'unmeasured') : known, measured: !missing && tokensTotal > 0 }
    }
    case 'active':
      return { text: hours(activeDuration), measured: activeDuration > 0 }
    case 'costEstimate':
      return { text: runCount ? costText(costEstimate) : dollars(0), measured: costEstimate.kind === 'priced' && costEstimate.dollars > 0 }
    case 'waitedOnYou':
      return { text: String(waitCount) + ' · ' + hours(totalWaitDuration), measured: totalWaitDuration > 0 }
  }
}

/** One day's figure, written as the row's cells write theirs. */
function dayFigure(key: CompareMetric['key'], value: number | null): string {
  if (value === null) return 'unmeasured'
  switch (key) {
    case 'runs':
      return value.toLocaleString('en-US') + (value === 1 ? ' run' : ' runs')
    case 'tokens':
      return value.toLocaleString('en-US') + ' tok'
    case 'active':
    case 'waitedOnYou':
      return hours(value)
    case 'costEstimate':
      return dollars(value)
  }
}

/** The chart in words: its lowest and highest day, the days left out, and the change between the periods. */
function chartText({ key, dailySparkline }: CompareMetric, delta: number | null): string {
  const lead = labels[key] + ' per day: '
  if (isUnmeasured(dailySparkline)) return lead + 'unmeasured'
  const known = dailySparkline.flatMap(p => p.value ?? [])
  const missing = dailySparkline.length - known.length
  const percent = delta === null ? 0 : Math.round(Math.abs(delta))
  const change = delta === null ? 'no change figure between the periods'
    : percent === 0 ? 'about the same in Period B'
      : String(percent) + '% ' + (delta > 0 ? 'higher' : 'lower') + ' in Period B'
  return [
    lead + 'low ' + dayFigure(key, Math.min(...known)),
    'high ' + dayFigure(key, Math.max(...known)),
    ...(missing > 0 ? [String(missing) + (missing === 1 ? ' day' : ' days') + ' unmeasured'] : []),
    change,
  ].join(', ')
}

function MetricRow({ metric, view }: { metric: CompareMetric; view: CompareView }) {
  const a = figure(metric, view.summaryA, view.periodA)
  const b = figure(metric, view.summaryB, view.periodB)
  const delta = a.measured && b.measured ? metric.deltaPercent : null
  const polarity = metric.key === 'waitedOnYou' && delta !== null ? metric.polarity : 'neutral'
  const percent = delta === null ? '' : Math.abs(delta).toFixed(0) + '%'
  const change = delta === null ? '—' : (delta > 0 ? '+' : delta < 0 ? '-' : '') + percent
  const context = polarity === 'neutral' ? undefined : percent + (polarity === 'good' ? ' less' : ' more') + ' wait time'
  const { start, end } = view.sparkWindow
  const showYear = new Date(start).getFullYear() !== new Date(end - 1).getFullYear()
  const pointText = ({ date, value }: SparklinePoint): string =>
    dateLabel({ start: date, end: instant(date + 1) }, showYear) + ': ' + dayFigure(metric.key, value)
  const tone = { neutral: 'text-rx-dim', good: 'text-good', bad: 'text-bad' }

  return (
    <TableRow className={'hover:bg-rx-hover ' + (polarity === 'good' ? 'bg-good/[0.06]' : '')}>
      <th scope="row" className="h-9 border-b border-rx-border px-[10px] text-left font-sans font-medium">{labels[metric.key]}</th>
      <TableCell className="text-right whitespace-normal">{a.text}</TableCell>
      <TableCell className="text-right whitespace-normal">{b.text}</TableCell>
      <TableCell className={'text-right ' + tone[polarity]} data-polarity={polarity} aria-label={context}>{change}</TableCell>
      <TableCell>
        <Sparkline points={metric.dailySparkline} periodA={view.periodA} periodB={view.periodB}
          tone={polarity} ariaLabel={chartText(metric, delta)} pointText={pointText} />
      </TableCell>
    </TableRow>
  )
}

interface TableProps {
  readonly labels: readonly [string, string]
  readonly view: CompareView | null
  readonly error: string | null
}

export function CompareTable({ labels: [a, b], view, error }: TableProps) {
  return (
    <div className="overflow-x-auto rounded-md border border-rx-border bg-rx-panel">
      <ShadcnTable aria-label="Compare periods" className="min-w-[840px]">
        <TableHeader>
          <TableRow>
            <TableHead className="w-[16%]">metric</TableHead>
            <TableHead className="text-right whitespace-normal">{a}</TableHead>
            <TableHead className="text-right whitespace-normal">{b}</TableHead>
            <TableHead className="w-[12%] text-right">change</TableHead>
            <TableHead className="w-[clamp(240px,22vw,300px)]" aria-hidden="true" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {error ? (
            <TableRow><TableCell colSpan={5} className="text-bad"><span role="alert">{error}</span></TableCell></TableRow>
          ) : view ? view.metrics.map(metric => <MetricRow key={metric.key} metric={metric} view={view} />)
            : Object.values(labels).map(label => (
              <TableRow key={label}>
                <TableCell className="h-9">{label}</TableCell>
                {[1, 2, 3, 4].map(n => <TableCell key={n}><div className="ml-auto h-2 w-1/2 animate-pulse rounded bg-rx-hover" /></TableCell>)}
              </TableRow>
            ))}
        </TableBody>
      </ShadcnTable>
    </div>
  )
}
