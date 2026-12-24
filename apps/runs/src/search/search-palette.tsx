// `SearchPalette`: the ⌘K (Ctrl+K) search over runs, the files they touched and the tools they
// used. A bare `Modal` (Radix Dialog: focus trap, Esc, focus back to the opener) holds a combobox
// field and one listbox of sections. The reader ranks the matches, so the palette never filters or
// reorders what it is given.
//
//   ┌ 🔍 [query                         ] Searching…  × ┐
//   │ RUNS 12                                             │
//   │ ● title · project · Nov 20 · 1h 12m        ↵ open │
//   │ FILES 2   ▢ …/src/sender.ts                     3 │
//   │ TOOLS 1   ● Bash                                9 │
//   │ FILTER    ⏷ project: billing-api                   │
//   └─────────────────────────────────────────────────────┘
//
// Up and Down walk every item across the sections, Enter picks the highlighted one, Esc closes.
// Picking a run opens its Record page; a file, a tool or a filter suggestion becomes a filter chip.

import { modelFamilyOf } from 'agent-logs'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'

import { KeyHint } from '@/components/primitives/key-hint'
import { Modal } from '@/components/primitives/modal'
import { dayText, wallText } from '@/components/primitives/tooltip'
import { cn } from '@/lib/utils'

import type { SearchFileHit, SearchFilterSuggestion, SearchResult, SearchRow, SearchToolHit } from '../reader/api'
import { SWATCH_TOKEN, modelSwatchOf } from '../tokens/model-swatch'
import { shortPath } from './filter-chips'
import { itemsOf, sectionsOf } from './palette-items'
import type { PaletteItem, PaletteSection } from './palette-items'

export const PALETTE_TITLE = 'Search runs, files and tools'
export const PALETTE_PLACEHOLDER = 'Search runs, files, tools'
export const SEARCHING_TEXT = 'Searching…'
export const OPEN_HINT = '↵ open'
export const emptyText = (query: string): string => `No matching runs, files, or tools for '${query}'`

export interface SearchPaletteProps {
  readonly open: boolean
  readonly query: string
  /** The reply for the query, or null with no query (or none back yet). */
  readonly results: SearchResult | null
  /** The newest runs, listed while the query is empty. */
  readonly recent: readonly SearchRow[]
  readonly loading?: boolean
  readonly error?: string | null
  readonly onOpenChange: (open: boolean) => void
  readonly onQueryChange: (query: string) => void
  readonly onSelectRun: (row: SearchRow) => void
  readonly onSelectFile: (hit: SearchFileHit) => void
  readonly onSelectTool: (hit: SearchToolHit) => void
  readonly onApplyFilter: (suggestion: SearchFilterSuggestion) => void
}

const ROW = 'flex h-[26px] cursor-default items-center gap-[var(--rx-space-sm)] rounded-sm px-[var(--rx-space-sm)] text-rx-fg'

function Dot({ color }: { readonly color: string }) {
  return <span aria-hidden="true" className="size-[9px] shrink-0 rounded-full" style={{ backgroundColor: color }} />
}

function FileIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0 text-rx-dim" fill="none" stroke="currentColor" strokeWidth="1">
      <path d="M3 1.5h4l2.5 2.5v6.5h-6.5z M7 1.5v2.5h2.5" />
    </svg>
  )
}

function FilterIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0 text-rx-dim" fill="none" stroke="currentColor" strokeWidth="1">
      <path d="M1.5 2h9l-3.5 4v3.5l-2 1v-4.5z" />
    </svg>
  )
}

function SearchIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5 shrink-0 text-rx-dim" fill="none" stroke="currentColor" strokeWidth="1.2">
      <circle cx="6" cy="6" r="4.25" />
      <path d="M9.2 9.2l3.3 3.3" />
    </svg>
  )
}

const Count = ({ n }: { readonly n: number }) => <span className="ml-auto shrink-0 pl-[var(--rx-space-sm)] text-rx-dim tabular-nums">{n}</span>

/** One item's row content, without the highlight. */
function ItemBody({ item, active }: { readonly item: PaletteItem; readonly active: boolean }): ReactNode {
  switch (item.kind) {
    case 'run': {
      const r = item.row
      return (
        <>
          <Dot color={`var(${SWATCH_TOKEN[modelSwatchOf(modelFamilyOf(r.primaryModel))]})`} />
          <span className="min-w-0 truncate">
            {r.title}
            <span className="text-rx-dim">
              {' · '}
              {r.projectName} · {dayText(r.startedAt)} · {wallText(r.wallDuration)}
            </span>
          </span>
          {active ? (
            <span className="ml-auto shrink-0" data-slot="open-hint">
              <KeyHint keys={OPEN_HINT} />
            </span>
          ) : null}
        </>
      )
    }
    case 'file':
      return (
        <>
          <FileIcon />
          <span className="min-w-0 truncate" title={item.hit.path}>
            {shortPath(item.hit.path)}
          </span>
          <Count n={item.hit.runCount} />
        </>
      )
    case 'tool':
      return (
        <>
          <Dot color={`var(--rx-tool-${item.hit.category.toLowerCase()})`} />
          <span className="min-w-0 truncate">{item.hit.rawToolName}</span>
          <Count n={item.hit.runCount} />
        </>
      )
    case 'filter':
      return (
        <>
          <FilterIcon />
          <span className="min-w-0 truncate">{item.suggestion.label}</span>
        </>
      )
  }
}

export function SearchPalette({
  open,
  query,
  results,
  recent,
  loading = false,
  error = null,
  onOpenChange,
  onQueryChange,
  onSelectRun,
  onSelectFile,
  onSelectTool,
  onApplyFilter,
}: SearchPaletteProps) {
  const base = useId()
  const listId = `${base}-list`
  const optionId = (i: number): string => `${base}-opt-${String(i)}`
  // A query lists only its reply; the newest runs belong to the empty field.
  const typed = query.trim() !== ''
  const sections = useMemo<readonly PaletteSection[]>(() => (typed ? (results === null ? [] : sectionsOf(results, [])) : sectionsOf(null, recent)), [typed, results, recent])
  const items = useMemo(() => itemsOf(sections), [sections])
  // The highlight follows its item by key, so a newer reply for the same query keeps it; a new
  // query (or a fresh opening, which empties the query) starts again from the top.
  const [picked, setPicked] = useState<{ readonly query: string; readonly key: string } | null>(null)
  const activeKey = picked?.query === query ? picked.key : null
  const setActiveKey = (key: string | null): void => {
    setPicked(key === null ? null : { query, key })
  }
  useEffect(() => {
    if (open) setPicked(null)
  }, [open])
  const found = items.findIndex((it) => it.key === activeKey)
  const active = found >= 0 ? found : items.length > 0 ? 0 : -1
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (active < 0) return
    listRef.current?.querySelector(`[data-index="${String(active)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const pick = (item: PaletteItem): void => {
    switch (item.kind) {
      case 'run':
        onSelectRun(item.row)
        return
      case 'file':
        onSelectFile(item.hit)
        return
      case 'tool':
        onSelectTool(item.hit)
        return
      case 'filter':
        onApplyFilter(item.suggestion)
        return
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (items.length === 0) return
      const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, active + 1) : Math.max(0, active - 1)
      setActiveKey(items[next]?.key ?? null)
    } else if (event.key === 'Enter') {
      const item = items[active]
      // While a typed query's reply is on its way, the list is the last query's: open none of it.
      if (item === undefined || event.nativeEvent.isComposing || (typed && loading)) return
      event.preventDefault()
      pick(item)
    }
  }

  const q = query.trim()
  const empty = q !== '' && results !== null && !loading && error === null && items.length === 0
  let index = 0

  return (
    <Modal open={open} title={PALETTE_TITLE} width="md" bare onOpenChange={onOpenChange}>
      <div className="flex min-h-0 flex-col font-mono text-data" data-testid="search-palette" data-loading={loading ? 'true' : 'false'}>
        <div className="flex h-10 shrink-0 items-center gap-[var(--rx-space-sm)] border-b border-rx-border px-[var(--rx-space-md)]">
          <SearchIcon />
          <input
            type="text"
            role="combobox"
            aria-label={PALETTE_TITLE}
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? optionId(active) : undefined}
            data-testid="search-palette-input"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder={PALETTE_PLACEHOLDER}
            value={query}
            className="h-full min-w-0 flex-1 bg-transparent text-body text-rx-fg outline-none placeholder:text-rx-dim"
            onChange={(event) => {
              performance.mark('runs:palette-input', { detail: { queryLength: event.target.value.trim().length } })
              onQueryChange(event.target.value)
            }}
            onKeyDown={onKeyDown}
          />
          {loading ? (
            <span className="shrink-0 text-micro text-rx-dim" data-testid="search-palette-loading">
              {SEARCHING_TEXT}
            </span>
          ) : null}
          <DialogPrimitive.Close
            aria-label="Close search"
            className={cn(
              'inline-flex size-[22px] shrink-0 cursor-default items-center justify-center rounded-sm text-body leading-none text-rx-dim hover:text-rx-fg',
              'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
            )}
          >
            <span aria-hidden="true">×</span>
          </DialogPrimitive.Close>
        </div>

        {error !== null ? (
          <div role="alert" className="px-[var(--rx-space-md)] py-[var(--rx-space-sm)] text-bad" data-testid="search-palette-error">
            {error}
          </div>
        ) : null}

        <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="search-palette-list">
          {sections.map((section, s) => (
            <div
              key={section.id}
              role="group"
              aria-labelledby={`${base}-${section.id}`}
              data-section={section.id}
              className={cn('px-[var(--rx-space-sm)] py-1', s > 0 && 'mx-[var(--rx-space-sm)] border-t border-rx-border px-0')}
            >
              <div id={`${base}-${section.id}`} className="flex h-6 items-center gap-1.5 px-[var(--rx-space-sm)] text-micro font-semibold text-rx-dim">
                {section.title}
                {section.count !== null ? <span className="font-normal">{section.count}</span> : null}
              </div>
              {section.items.map((item) => {
                const i = index
                index += 1
                const on = i === active
                return (
                  <div
                    key={item.key}
                    id={optionId(i)}
                    role="option"
                    aria-selected={on}
                    data-index={i}
                    data-kind={item.kind}
                    data-run-id={item.kind === 'run' ? item.row.runId : undefined}
                    data-testid="search-palette-item"
                    className={cn(ROW, on && 'bg-rx-hover')}
                    onMouseDown={(event) => {
                      // Keep focus in the field, so the keys still work after a click.
                      event.preventDefault()
                    }}
                    onMouseMove={() => {
                      if (!on) setActiveKey(item.key)
                    }}
                    onClick={() => {
                      if (typed && loading) return
                      pick(item)
                    }}
                  >
                    <ItemBody item={item} active={on} />
                  </div>
                )
              })}
            </div>
          ))}
          {empty ? (
            <div className="px-[var(--rx-space-md)] py-[var(--rx-space-lg)] text-center text-rx-dim" data-testid="search-palette-empty">
              {emptyText(q)}
            </div>
          ) : null}
          {q === '' && items.length === 0 ? <div className="px-[var(--rx-space-md)] py-[var(--rx-space-md)] text-rx-dim">Type to search runs, files and tools.</div> : null}
        </div>
      </div>
    </Modal>
  )
}
