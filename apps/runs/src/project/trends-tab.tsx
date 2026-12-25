// The Project drawer's Trends tab: runs, tokens and active hours per day or week, split by model
// or source, under one crosshair. It asks `getProjectTrends` when it opens, its controls change,
// or a refreshed project view supplies a new scope.
//
// The line above the charts reads the crosshair's bucket, and its runs go to the galaxy to be
// ringed. The pointer previews a bucket. A click or an arrow key picks one, and it stays picked
// while a chart has the focus, whatever the pointer crosses, so the person can go and look at the
// ringed dots. Another click or arrow key moves it. Leaving the charts, or losing them to a
// failed request, lets it go.

import type { Instant } from 'agent-logs'
import { useEffect, useMemo, useRef, useState } from 'react'

import { ColorLegend } from '@/components/primitives/color-legend'
import type { ColorLegendItem } from '@/components/primitives/color-legend'
import { Select } from '@/components/primitives/select'
import { Tabs } from '@/components/primitives/tabs'
import { countText, durationText } from '@/lib/time-format'
import { costLine, tokensText } from '@/lib/usage-format'

import type { ProjectTrends, ProjectViewRequest, ReaderClient, TrendBucket, TrendSlice } from '../reader/api'
import { dayText } from '../strip/strip-layout'
import { modelSwatchOf, SWATCH_TOKEN } from '../tokens/model-swatch'
import { tokenValue } from '../tokens/tokens'
import { DotChart, spansYears, tokensUnmeasured } from './dot-chart'
import type { DotChartMetric, TrendBucketPoint } from './dot-chart'

type Granularity = ProjectTrends['granularity']
type SplitBy = ProjectTrends['splitBy']

const GRANULARITIES = [{ value: 'day', label: 'per day' }, { value: 'week', label: 'per week' }] as const
const SPLITS = [{ value: 'model', label: 'model' }, { value: 'source', label: 'source' }] as const
const CHARTS: readonly { readonly metric: DotChartMetric; readonly title: string; readonly pick: (s: TrendSlice) => number }[] = [
  { metric: 'runs', title: 'RUNS', pick: (s) => s.runCount },
  { metric: 'tokens', title: 'TOKENS', pick: (s) => s.tokensTotal },
  { metric: 'activeHours', title: 'ACTIVE HOURS', pick: (s) => s.activeDuration },
]

/** Color on a dot means a model, so sources take four steps of gray, brightest for the most runs. */
export const SOURCE_GRAYS = ['#D4D8E0', '#9AA1AD', '#6B7280', '#4B5260'] as const

/** Each key's color, and the legend. With five or more sources, all past the third share the last gray and one label. */
export function seriesOf(trends: Pick<ProjectTrends, 'splitBy' | 'buckets'>): { readonly colors: ReadonlyMap<string, string>; readonly legend: readonly ColorLegendItem[] } {
  // The reader's stacking order: most runs first, then by key.
  const totals = new Map<string, number>()
  for (const b of trends.buckets) for (const s of b.breakdown) totals.set(s.key, (totals.get(s.key) ?? 0) + s.runCount)
  const keys = [...totals].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1)).map(([key]) => key)
  const colorOf = (key: string, i: number): string =>
    trends.splitBy === 'model' ? tokenValue(SWATCH_TOKEN[modelSwatchOf(key)]) : (SOURCE_GRAYS[i] ?? SOURCE_GRAYS[3])
  const items = keys.map((key, i) => ({ id: key, label: key, color: colorOf(key, i) }))
  const colors = new Map(items.map((item) => [item.id, item.color]))
  if (trends.splitBy === 'model' || items.length <= SOURCE_GRAYS.length) return { colors, legend: items }
  return { colors, legend: [...items.slice(0, 3), { id: 'more', label: `${String(items.length - 3)} more`, color: SOURCE_GRAYS[3] }] }
}

/** `Nov 14 · 9 runs · 13.0M tok · 2h 24m active · Est. $38.00`; a bucket with no runs stops at `0 runs`. */
export function readoutOf(bucket: TrendBucket, granularity: Granularity, timeZone: string, withYear: boolean): string {
  const date = dayText(timeZone, bucket.bucketStart, withYear)
  const lead = [granularity === 'week' ? `Week of ${date}` : date, `${countText(bucket.runCount)} ${bucket.runCount === 1 ? 'run' : 'runs'}`]
  if (bucket.runCount === 0) return lead.join(' · ')
  return [
    ...lead,
    tokensUnmeasured(bucket) ? 'tokens unmeasured' : tokensText(bucket.tokensTotal),
    `${durationText(bucket.activeDuration)} active`,
    costLine(bucket.costEstimate),
  ].join(' · ')
}

export interface TrendsTabProps {
  readonly client: ReaderClient | null
  readonly scope: ProjectViewRequest | null
  /** The picked bucket's runs, for the galaxy to ring; null when no bucket is picked. */
  readonly onBucketRuns: (runIds: ReadonlySet<string> | null) => void
}

const NO_BUCKETS: readonly TrendBucket[] = []

export function TrendsTab({ client, scope, onBucketRuns }: TrendsTabProps) {
  const [granularity, setGranularity] = useState<Granularity>('day')
  const [splitBy, setSplitBy] = useState<SplitBy>('model')
  // A reply shows only for the displayed project scope and the controls that asked for it.
  const asked = useMemo(() => ({ scope, granularity, splitBy }), [scope, granularity, splitBy])
  const [shown, setShown] = useState<{ readonly asked: typeof asked; readonly trends: ProjectTrends } | null>(null)
  const [failed, setFailed] = useState<{ readonly asked: typeof asked; readonly why: string } | null>(null)
  /** The crosshair's bucket. `held` when a click or a key chose it, not a passing pointer. */
  const [picked, setPicked] = useState<{ readonly start: Instant; readonly held: boolean } | null>(null)
  const stackRef = useRef<HTMLDivElement>(null)
  const timeZone = scope?.timeZone ?? 'UTC'

  useEffect(() => {
    const { scope, granularity, splitBy } = asked
    if (client === null || scope === null) return
    const pending = new AbortController()
    const { signal } = pending
    performance.mark('runs:trends-ask', { detail: { range: scope.range, granularity, splitBy } })
    void client.getProjectTrends({ ...scope, granularity, splitBy }, { signal }).then((reply) => {
      if (signal.aborted) return
      setFailed(reply.ok ? null : { asked, why: reply.error.kind })
      if (reply.ok) setShown({ asked, trends: reply.value })
      // The error takes the charts away, and the focus and the pointer with them. React reports no
      // blur or pointer leave for that, so the bucket has to go here or it returns with the charts.
      else setPicked(null)
    })
    return () => {
      pending.abort()
    }
  }, [client, asked])

  const trends = shown?.asked === asked ? shown.trends : null
  const error = failed?.asked === asked ? failed.why : null
  const { legend, charts } = useMemo(() => {
    const series = trends === null ? null : seriesOf(trends)
    return {
      legend: series?.legend ?? [],
      charts: CHARTS.map(({ metric, title, pick }) => ({
        metric,
        title,
        points: (trends?.buckets ?? NO_BUCKETS).map((b): TrendBucketPoint => ({
          ...b,
          breakdown: b.breakdown.map((s) => ({ key: s.key, color: series?.colors.get(s.key) ?? '', value: pick(s) })),
        })),
      })),
    }
  }, [trends])

  useEffect(() => {
    if (trends === null) return
    performance.clearMarks('runs:trends-page')
    // Figures only: no run id, title or source label.
    const buckets = trends.buckets.map((b) => ({ start: b.bucketStart, runs: b.runCount, tokens: b.tokensTotal, active: b.activeDuration, runIds: b.runIds.length }))
    performance.mark('runs:trends-page', { detail: { range: scope?.range, granularity: trends.granularity, splitBy: trends.splitBy, buckets } })
  }, [trends, scope])

  const bucket = error === null ? trends?.buckets.find((b) => b.bucketStart === picked?.start) : undefined
  useEffect(() => {
    if (bucket === undefined) return
    onBucketRuns(new Set<string>(bucket.runIds))
    return () => {
      onBucketRuns(null)
    }
  }, [bucket, onBucketRuns])

  const hover = (next: TrendBucketPoint | null): void => {
    const held = picked?.held === true && stackRef.current?.contains(document.activeElement) === true
    // A held bucket that a refresh took off the charts gives way to the pointer, but not to its leaving.
    if (held && (next === null || bucket !== undefined)) return
    setPicked(next === null ? null : { start: next.bucketStart, held: false })
  }

  return (
    <section aria-label="Trends" className="flex flex-col gap-4 py-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Tabs variant="inline" ariaLabel="Trend buckets" items={GRANULARITIES} value={granularity} onValueChange={setGranularity} />
        <Select prefixLabel="split by:" ariaLabel="Split by" options={SPLITS} value={splitBy} onValueChange={setSplitBy} />
        <ColorLegend items={legend} ariaLabel={splitBy === 'model' ? 'Models' : 'Sources'} />
      </div>
      <p role="status" aria-live="polite" data-testid="trend-readout" className="m-0 min-h-[31px] rounded-sm border border-rx-border bg-rx-panel px-2 py-1.5 font-mono text-data text-rx-fg">
        {bucket === undefined || trends === null ? (
          <span className="text-rx-dim">Hover a {granularity}, click to keep it, or use ←/→</span>
        ) : (
          readoutOf(bucket, granularity, timeZone, spansYears(trends.buckets, timeZone))
        )}
      </p>
      {error !== null ? (
        <p role="alert" className="font-mono text-data text-bad">Could not load trends ({error}).</p>
      ) : (
        <div
          ref={stackRef}
          className="flex flex-col gap-4"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setPicked(null)
          }}
        >
          {charts.map(({ metric, title, points }) => (
            <DotChart
              key={metric}
              metric={metric}
              title={`${title} PER ${granularity.toUpperCase()}`}
              granularity={granularity}
              buckets={points}
              timeZone={timeZone}
              hoveredBucketStart={bucket?.bucketStart ?? null}
              loading={trends === null}
              onHoverBucket={hover}
              onPickBucket={(next) => {
                setPicked({ start: next.bucketStart, held: true })
              }}
            />
          ))}
        </div>
      )}
    </section>
  )
}
