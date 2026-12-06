// `FilterBar`: a 36 px strip over the galaxy while a filter narrows the Index. Each filter the
// search palette added is a removable chip; `Reset` clears them all. With no filter the bar is
// not rendered, so the field keeps its full height.

import { Button } from '@/components/primitives/button'
import { Chip } from '@/components/primitives/chip'

export interface FilterBarChip {
  readonly id: string
  readonly label: string
  /** The unshortened filter, when `label` shortens it (a long path). */
  readonly title?: string
}

export interface FilterBarProps {
  readonly chips: readonly FilterBarChip[]
  readonly onRemoveChip: (id: string) => void
  readonly onResetAll: () => void
}

export function FilterBar({ chips, onRemoveChip, onResetAll }: FilterBarProps) {
  if (chips.length === 0) return null
  return (
    <div
      role="region"
      aria-live="polite"
      aria-label="Active filters"
      data-testid="filter-bar"
      className="flex h-9 shrink-0 items-center gap-[var(--rx-space-sm)] border-b border-rx-border bg-rx-bar px-[14px] font-mono text-data"
    >
      <span className="shrink-0 text-rx-dim">showing</span>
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
        <Button size="sm" onClick={onResetAll}>
          Reset
        </Button>
      </span>
    </div>
  )
}
