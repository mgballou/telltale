// `RecordHeader`: the Record screen's title band. The
// title and one mono line of facts on the left; Est. $ and tokens together as the hero on the right.
// Estimated dollars lead; no plan %.
//
// Est. $ sits in the hero, not in the facts line, so the line ends at turns. Each fact is its
// own span with a `data-field`, so `app-check record` reads
// them one by one.

import type { Run } from 'agent-logs'

import { costText, TOKENS_UNMEASURED, tokensText } from '@/lib/usage-format'
import { countText, dateSpanText, durationText } from '@/lib/time-format'
import { cn } from '@/lib/utils'

import { Button } from './primitives/button'
import { useHoverTip } from './primitives/tooltip'

export interface RecordHeaderProps {
  readonly title: Run['title'];
  readonly primaryModel: Run['primaryModel'];
  readonly runner: Run['runner']; // 'claude_code' | 'codex' | 'agy' -> "Claude Code" | "Codex" | "Antigravity"
  readonly sourceLabel: Run['sourceLabel'];
  readonly startedAt: Run['startedAt'];
  readonly endedAt: Run['endedAt'];
  readonly wallDuration: Run['wallDuration'];
  readonly activeDuration: Run['activeDuration'];
  readonly stepCount: Run['stepCount'];
  readonly subAgentCount: Run['subAgentCount'];
  readonly turnCount: Run['turnCount'];
  readonly tokensTotal: Run['tokensTotal'];
  readonly unmeasuredTokens?: Extract<Run['tokens'], { kind: 'unmeasured' }>; // set when the log gives no usage: `tokensTotal` is then no figure
  readonly costEstimate: Run['costEstimate'];
  readonly loading?: boolean;
  readonly onDelivery?: () => void; // opens "Did it ship?" for this run's goal
  readonly onShare?: () => void; // opens the share preview; nothing is sent before its own Send
}

export const RUNNER_TEXT: Readonly<Record<Run['runner'], string>> = { claude_code: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }

/** A session with no first prompt reads `Untitled session`. */
export const UNTITLED = 'Untitled session'

const plural = (n: number, one: string, many: string): string => `${countText(n)} ${n === 1 ? one : many}`

/** The facts line, field by field, in order. The dates read in the local zone unless a test names one. */
export function headerFacts(p: RecordHeaderProps, timeZone?: string, now?: number): readonly { readonly field: string; readonly text: string }[] {
  return [
    { field: 'model', text: p.primaryModel },
    { field: 'runner', text: RUNNER_TEXT[p.runner] },
    { field: 'source', text: p.sourceLabel },
    { field: 'dates', text: dateSpanText(p.startedAt, p.endedAt, timeZone, now) },
    { field: 'wall', text: `wall ${durationText(p.wallDuration)}` },
    { field: 'active', text: `active ${durationText(p.activeDuration)}` },
    { field: 'steps', text: plural(p.stepCount, 'step', 'steps') },
    { field: 'sub-agents', text: plural(p.subAgentCount, 'sub-agent', 'sub-agents') },
    { field: 'turns', text: plural(p.turnCount, 'turn', 'turns') },
  ]
}

export function RecordHeader(props: RecordHeaderProps) {
  const { title, tokensTotal, unmeasuredTokens, costEstimate, loading = false, onDelivery, onShare } = props
  const cost = costText(costEstimate)
  const reason = costEstimate.kind === 'unpriced' && cost.kind === 'none' ? cost.note : null
  const priceTable = `price table ${costEstimate.priceTableVersion}`
  const tip = useHoverTip(loading ? null : [priceTable, reason, unmeasuredTokens?.why ?? null].filter((part) => part !== null).join(' · '))
  const shownTitle = title.trim() === '' ? UNTITLED : title
  const tokens = loading ? '—' : unmeasuredTokens === undefined ? tokensText(tokensTotal) : TOKENS_UNMEASURED
  const lead = loading ? '—' : cost.lead
  const note = loading ? null : reason === null ? cost.note : 'unpriced'
  const promoted = !loading && cost.kind === 'none'

  return (
    <header
      className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-x-[24px] px-[18px] pt-[12px] pb-[6px]"
      data-testid="record-header"
      data-loading={loading ? 'true' : 'false'}
    >
      <div className="min-w-0">
        {loading ? (
          <div aria-hidden="true" data-testid="record-title-skeleton" className="my-[3px] h-[22px] w-[min(420px,60%)] rounded-sm bg-rx-panel" />
        ) : (
          <h1 data-testid="record-title" title={shownTitle} className="line-clamp-2 font-sans text-h1 text-rx-fg [overflow-wrap:anywhere]">
            {shownTitle}
          </h1>
        )}
        <div className="mt-[4px] flex min-w-0 flex-wrap items-center gap-x-[12px] gap-y-[4px]">
          <div data-testid="record-meta" className="flex min-w-0 flex-wrap font-mono text-data text-rx-dim">
            {headerFacts(props).map((f, i, all) => (
              // The dot rides at the end of each fact, so a wrapped line never starts with one.
              <span key={f.field} className="whitespace-nowrap">
                <span data-field={f.field}>{loading ? '—' : f.text}</span>
                {i < all.length - 1 ? (
                  <span aria-hidden="true" className="px-[6px]">
                    ·
                  </span>
                ) : null}
              </span>
            ))}
          </div>
          {onDelivery === undefined ? null : <Button size="sm" onClick={onDelivery}>Did it ship?</Button>}
          {onShare === undefined ? null : <Button size="sm" onClick={onShare}>Share</Button>}
        </div>
      </div>
      <div
        role="group"
        aria-label={`Estimated cost ${lead}${note === null ? '' : ` (${note})`}, ${tokens}`}
        data-testid="record-hero"
        data-cost-kind={cost.kind}
        tabIndex={loading ? undefined : 0}
        className="rounded-sm text-right font-mono focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-rx-focus"
        {...tip.bind}
      >
        <div className="flex items-baseline justify-end gap-[8px] whitespace-nowrap">
          <span data-field="cost" className={cn('text-[30px] leading-[1.1] font-medium', cost.kind === 'priced' || loading ? 'text-rx-fg' : 'text-rx-dim', loading && 'text-rx-muted')}>
            {lead}
          </span>
          {note !== null ? (
            <span data-field="cost-note" className="text-data text-rx-dim">
              ({note})
            </span>
          ) : null}
          <span data-field="tokens" className={cn('text-data', promoted ? 'text-rx-fg' : 'text-rx-dim')}>
            {tokens}
          </span>
        </div>
        {tip.card}
      </div>
    </header>
  )
}
