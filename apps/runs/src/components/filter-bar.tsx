// `FilterBar`: a 36 px strip over a screen while a filter narrows it. Each filter the search
// palette added is a removable chip; `Reset` clears them all. With no filter the bar is not
// rendered, so the field keeps its full height.
//
// Project and Compare have no source checkboxes, so there the bar also counts the sources on show:
// `showing 1 of 4 sources · ci-vm-02`, and `0 of 4 sources · all hidden` when none is.

import { Button } from '@/components/primitives/button'
import { Chip } from '@/components/primitives/chip'

import type { QueryScope } from '../reader/api'

export interface FilterBarChip {
  readonly id: string
  readonly label: string
  /** The unshortened filter, when `label` shortens it (a long path). */
  readonly title?: string
}

/** Said where runs exist but the hidden sources or filters leave none. */
export const NO_RUNS_TEXT = 'No runs match active filters'

export interface FilterBarSources {
  /** Every source label; empty until the reader names them. */
  readonly labels: readonly string[]
  /** The labels unchecked on the Index. */
  readonly hidden: readonly string[]
}

/** The narrowing Project and Compare carry over from the Index. */
export type Narrowing = Pick<QueryScope, 'filters' | 'hiddenSourceLabels'>

export interface FilterBarProps {
  /** Left out on the Index, whose rail shows the sources. */
  readonly sources?: FilterBarSources
  readonly chips: readonly FilterBarChip[]
  readonly onRemoveChip: (id: string) => void
  readonly onResetAll: () => void
}

/** Whether any source is hidden, and the bar's words for the ones on show. */
function sourcesOf({ labels, hidden }: FilterBarSources): { readonly narrowed: boolean; readonly none: boolean; readonly text: string } {
  if (labels.length === 0) return { narrowed: hidden.length > 0, none: false, text: hidden.length > 0 ? 'some sources hidden' : '' }
  // A label hidden and since removed from Sources narrows nothing.
  const shown = labels.filter((label) => !hidden.includes(label))
  const narrowed = shown.length < labels.length
  const which = shown.length === 0 ? ' · all hidden' : narrowed ? ` · ${shown.join(', ')}` : ''
  return { narrowed, none: shown.length === 0, text: `${String(shown.length)} of ${String(labels.length)} sources${which}` }
}

export function FilterBar({ sources, chips, onRemoveChip, onResetAll }: FilterBarProps) {
  const source = sources === undefined ? null : sourcesOf(sources)
  if (chips.length === 0 && source?.narrowed !== true) return null
  return (
    <div
      role="region"
      aria-live="polite"
      aria-label="Active filters"
      data-testid="filter-bar"
      className="flex h-9 shrink-0 items-center gap-[var(--rx-space-sm)] border-b border-rx-border bg-rx-bar px-[14px] font-mono text-data"
    >
      <span className="shrink-0 text-rx-dim">showing</span>
      {source === null || source.text === '' ? null : (
        <span className="max-w-1/2 shrink-0 truncate text-rx-fg" title={source.text} data-testid="filter-sources">
          {source.text}
        </span>
      )}
      <ul className="flex min-w-0 flex-1 items-center gap-[var(--rx-space-sm)] overflow-hidden" aria-label="Filters">
        {chips.map((chip) => (
          <li key={chip.id} className="flex min-w-0 shrink-0" data-testid="filter-chip" data-chip-id={chip.id}>
            <Chip
              label={chip.label}
              title={chip.title}
              removable
              onRemove={() => {
                onRemoveChip(chip.id)
              }}
            />
          </li>
        ))}
      </ul>
      <span className="shrink-0" data-testid="filter-reset">
        <Button size="sm" active={source?.none === true} onClick={onResetAll}>
          Reset
        </Button>
      </span>
    </div>
  )
}
