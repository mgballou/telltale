// `TopBar`. Bespoke: shadcn has no desktop
// shell header. One 44 px row: window inset, `Runs`, a divider, the breadcrumb (and `Esc` on
// Project), the centered search trigger with its keys, the range tabs and `Sources (n)`.

import { Fragment } from 'react'

import { Button } from '@/components/primitives/button'
import { KeyHint } from '@/components/primitives/key-hint'
import { Tabs } from '@/components/primitives/tabs'
import { searchKeys } from '@/lib/platform'
import { cn } from '@/lib/utils'

import type { SourceDot } from './source-status'

export type TimeRangeKey = '24h' | '7d' | '30d' | 'all'

export interface BreadcrumbSegment {
  readonly label: string // e.g., "All projects", Project.name, Run.title, "Compare periods", "Sources"
  readonly onClick?: () => void // undefined on active leaf segment
}

export interface TopBarProps {
  readonly appName: string
  readonly breadcrumbs: readonly BreadcrumbSegment[]
  readonly showEscProjectButton: boolean
  readonly range: TimeRangeKey
  readonly rangeTabsActive: boolean
  readonly sourceLabelCount: number
  /**
   * The dot on `Sources (n)`. `sourceStatus` takes `ok | warning | error`; this adds
   * `scanning`, shown while a scan runs, and `null` for no dot.
   */
  readonly sourceDot: SourceDot
  readonly sourcesActive: boolean
  /** Left padding for window controls drawn over the page (macOS traffic lights); 0 on Windows. */
  readonly windowInset: number
  readonly onOpenSearch: () => void
  readonly onRangeChange: (range: TimeRangeKey) => void
  readonly onOpenSources: () => void
  readonly onEscProject?: () => void
}

export const RANGE_ITEMS: readonly { readonly value: TimeRangeKey; readonly label: string }[] = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: 'all', label: 'All' },
]

/** The trigger's hover text: what it searches, and its keys. */
export const searchTitle = (): string => `Search runs, files and tools (${searchKeys()})`

const DOT_CLASS: Record<Exclude<SourceDot, null>, string> = {
  scanning: 'bg-rx-dim',
  warning: 'bg-warn',
  error: 'bg-bad',
}

const DOT_WORDS: Record<Exclude<SourceDot, null>, string> = {
  scanning: 'scanning',
  warning: 'a source has warnings',
  error: 'a source failed to scan',
}

function Breadcrumb({ segments }: { readonly segments: readonly BreadcrumbSegment[] }) {
  return (
    <nav aria-label="Breadcrumb" className="min-w-0" data-testid="topbar-breadcrumb">
      <ol className="flex min-w-0 items-center gap-[var(--rx-space-sm)] font-mono text-data whitespace-nowrap">
        {segments.map((segment, i) => {
          const last = i === segments.length - 1
          return (
            <Fragment key={`${String(i)}-${segment.label}`}>
              {i > 0 ? (
                <li aria-hidden="true" className="shrink-0 text-rx-dim select-none">
                  ›
                </li>
              ) : null}
              <li className={cn('min-w-0', last ? 'truncate' : 'shrink-0')}>
                {segment.onClick !== undefined && !last ? (
                  <button
                    type="button"
                    className={cn(
                      'cursor-default rounded-sm text-rx-dim hover:text-rx-fg',
                      'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
                    )}
                    onClick={segment.onClick}
                  >
                    {segment.label}
                  </button>
                ) : (
                  <span aria-current={last ? 'page' : undefined} className={last ? 'text-rx-fg' : 'text-rx-dim'}>
                    {segment.label}
                  </span>
                )}
              </li>
            </Fragment>
          )
        })}
      </ol>
    </nav>
  )
}

export function TopBar({
  appName,
  breadcrumbs,
  showEscProjectButton,
  range,
  rangeTabsActive,
  sourceLabelCount,
  sourceDot,
  sourcesActive,
  windowInset,
  onOpenSearch,
  onRangeChange,
  onOpenSources,
  onEscProject,
}: TopBarProps) {
  const sourcesName =
    sourceDot === null
      ? `Sources (${String(sourceLabelCount)})`
      : `Sources (${String(sourceLabelCount)}), ${DOT_WORDS[sourceDot]}`

  return (
    <header
      role="banner"
      className="grid h-[var(--rx-topbar-h)] shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-[14px] border-b border-rx-border bg-rx-bar px-[14px] whitespace-nowrap"
      data-testid="app-topbar"
      // With the window controls in this bar there is no title bar, so the bar moves the window. Its buttons still click.
      data-tauri-drag-region={windowInset > 0 ? 'deep' : undefined}
    >
      <div className="flex min-w-0 items-center gap-[14px]" style={windowInset > 0 ? { paddingLeft: windowInset } : undefined}>
        <span className="shrink-0 font-sans text-brand tracking-tight text-rx-fg" data-testid="app-name">
          {appName}
        </span>
        <span aria-hidden="true" className="h-5 w-px shrink-0 bg-rx-border-strong" />
        <div className="flex min-w-0 items-center">
          <Breadcrumb segments={breadcrumbs} />
          {showEscProjectButton && onEscProject !== undefined ? (
            // The breadcrumb's own gap, no more.
            <span className="ml-[var(--rx-space-sm)] inline-flex shrink-0 items-center" data-testid="topbar-esc">
              <KeyHint keys="Esc" label="Back to all projects" clickable onClick={onEscProject} />
            </span>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        title={searchTitle()}
        aria-label="Search runs, files, tools"
        data-testid="topbar-search"
        className={cn(
          'flex h-7 w-[clamp(340px,30vw,420px)] cursor-default items-center gap-[var(--rx-space-sm)] rounded-md border border-rx-border bg-rx-bar px-[var(--rx-space-sm)]',
          'font-mono text-data text-rx-dim hover:border-rx-border-strong hover:bg-rx-panel',
          'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
        )}
        onClick={onOpenSearch}
      >
        <KeyHint keys={searchKeys()} />
        <span className="truncate">Search runs, files, tools</span>
      </button>

      <div className="flex min-w-0 items-center justify-end gap-[14px]">
        {/* Off Index and Project the whole group dims, the range in force included. */}
        <div
          data-testid="topbar-range"
          data-active={rangeTabsActive}
          className={cn(!rangeTabsActive && '[&_[data-state=active]]:text-rx-dim! [&_[data-state=active]]:after:bg-rx-muted!')}
        >
          <Tabs
            ariaLabel="Time range"
            value={range}
            items={RANGE_ITEMS.map((item) => ({ ...item, disabled: !rangeTabsActive }))}
            onValueChange={onRangeChange}
          />
        </div>
        <span className="inline-flex" data-testid="topbar-sources" data-dot={sourceDot ?? ''} data-count={sourceLabelCount}>
          <Button active={sourcesActive} ariaLabel={sourcesName} trailingCount={sourceLabelCount} onClick={onOpenSources}>
            {/* The dot's place is kept when it is hidden, so the range tabs do not shift as a scan starts and ends. */}
            <span
              aria-hidden="true"
              data-slot={sourceDot === null ? 'source-dot-space' : 'source-dot'}
              className={cn('inline-block size-1.5 rounded-full', sourceDot === null ? 'invisible' : DOT_CLASS[sourceDot])}
            />
            Sources
          </Button>
        </span>
      </div>
    </header>
  )
}
