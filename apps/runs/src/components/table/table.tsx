// Table: the one data grid under the Project runs table, the Record step table,
// CompareTable and SourcesTable. Built from the shadcn table parts,
// TanStack Table for the one-column sort, TanStack Virtual for row windowing.
//
// How it fits together:
// - Sorting. `sort` and `onSortChange` make it controlled; without `sort` the table keeps its own.
//   A header click sorts by that column, a second click reverses it, and there is no unsorted step.
//   A column sorts first descending when its key is a number (newest, biggest), else ascending.
//   A row whose key is null (an unmeasured figure) stays last in both directions.
// - Rows. Virtual or not, rows stay in one <table>. A virtual table pads the body with two spacer
//   rows, so rows keep their keys and DOM as the window moves. A row is at least
//   30px tall; a cell that wraps (a run's TITLE) makes it taller, and the virtualizer measures it.
// - Keyboard. The <table> is one Tab stop (role="grid", aria-activedescendant). Up and Down move
//   the selected row, Home and End jump, Page Up and Page Down move a screen, Enter fires
//   `onRowClick`. `selectedRowId` seeds the selection and moves it when the caller changes it.
//   These keys act only while the <table> itself has focus, not a sort button or a cell's control.

import { createSortedRowModel, rowSortingFeature, tableFeatures, useTable, type ColumnDef, type RowData, type SortFn, type SortingState } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

import { cn } from '@/lib/utils'

import { ShadcnTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from './shadcn-table'

export type SortDirection = 'asc' | 'desc';

export interface TableColumn<Row> {
  readonly id: string;
  readonly header: string;
  readonly align?: 'left' | 'right';
  readonly width?: string; // CSS grid/col width
  readonly sortable?: boolean;
  /** Null for a figure that was not measured: its row sorts last both ways. */
  readonly sortKey?: (row: Row) => string | number | null;
  readonly renderCell: (row: Row) => ReactNode;
}

export interface TableProps<Row> {
  readonly columns: readonly TableColumn<Row>[];
  readonly rows: readonly Row[];
  readonly getRowId: (row: Row) => string;
  readonly sort?: { readonly columnId: string; readonly direction: SortDirection };
  readonly selectedRowId?: string | null;
  readonly hoveredRowId?: string | null;
  readonly virtualize?: boolean; // true for Record step table (up to 3,120+ rows)
  readonly rowTone?: (row: Row) => 'default' | 'wait' | 'error';
  readonly emptyMessage: string;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onSortChange?: (columnId: string, direction: SortDirection) => void;
  readonly onRowClick?: (row: Row) => void;
  readonly onRowHover?: (row: Row | null) => void;
  /** The keyboard moved the selection to this row. */
  readonly onRowSelect?: (row: Row) => void;
  /** Brings a row into view each time `key` changes: a selection made elsewhere. `center` shows what is on both sides of it. */
  readonly scrollTo?: { readonly index: number; readonly key: string; readonly align?: 'auto' | 'center' } | null;
  /** The last row of a virtual table's window, for a caller that pages rows in. */
  readonly onLastVisible?: (index: number) => void;
  /** Every row of a virtual table is `rowHeight`, so none is measured. */
  readonly fixedRows?: boolean;
  /** The height of a row, when it is not `TABLE_ROW_HEIGHT`: 45 holds two lines. */
  readonly rowHeight?: number;
  /** The height of each row, when they are not all alike. It takes the place of `rowHeight`. */
  readonly rowHeightOf?: (row: Row) => number;
  /** What a row shows as one cell over every column, such as a group's heading; null for a plain row. */
  readonly renderSpan?: (row: Row) => ReactNode;
  /** Whether a row that opens and closes others is open; undefined for a plain row. */
  readonly rowExpanded?: (row: Row) => boolean | undefined;
  /** Where a virtual table starts, read once as it mounts: a scroll offset `onScroll` gave. */
  readonly initialScrollTop?: number;
  readonly onScroll?: (scrollTop: number) => void;
  /** Names the grid, so the shell can give it focus again on the way back to its screen. */
  readonly focusKey?: string;
}

/** The smallest row: 12px type at 1.4 line height, 5px padding above and below, one hairline. */
export const TABLE_ROW_HEIGHT = 30
/** The sticky header row. */
export const TABLE_HEADER_HEIGHT = 28
/** Placeholder rows while loading (6 to 8). */
export const TABLE_LOADING_ROWS = 7
/** Rows rendered beyond the viewport on each side of a virtual table. */
const OVERSCAN = 10

/** What a table with no sortable column gives the sort model. */
const NO_ROWS: never[] = []

const FEATURES = tableFeatures({ rowSortingFeature, sortedRowModel: createSortedRowModel() })
type Features = typeof FEATURES

const COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Ascending order of two sort keys; numbers by value, text in natural order. */
export function compareSortKeys(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return COLLATOR.compare(String(a), String(b))
}

type SortState = NonNullable<TableProps<unknown>['sort']>

/** The sort a header click asks for: reverse the sorted column, or start a new one. */
export function nextSort<Row>(current: SortState | undefined, column: TableColumn<Row>, firstRow: Row | undefined): SortState {
  if (current?.columnId === column.id) return { columnId: column.id, direction: current.direction === 'asc' ? 'desc' : 'asc' }
  const sample = firstRow === undefined ? undefined : column.sortKey?.(firstRow)
  return { columnId: column.id, direction: typeof sample === 'number' ? 'desc' : 'asc' }
}

function canSort<Row>(column: TableColumn<Row>): boolean {
  return column.sortable === true && column.sortKey !== undefined
}

type Tone = 'default' | 'wait' | 'error'

interface RowViewProps<Row extends RowData> {
  readonly row: Row
  readonly rowId: string
  readonly domId: string
  readonly index: number
  readonly columns: readonly TableColumn<Row>[]
  readonly tone: Tone
  readonly span: ReactNode
  readonly expanded: boolean | undefined
  readonly selected: boolean
  readonly hovered: boolean
  readonly height: number | undefined
  readonly measure: ((el: Element | null) => void) | undefined
  readonly onClick: (rowId: string) => void
  readonly onEnter: (rowId: string) => void
}

function RowView<Row extends RowData>({ row, rowId, domId, index, columns, tone, span, expanded, selected, hovered, height, measure, onClick, onEnter }: RowViewProps<Row>) {
  const accent = selected && 'shadow-[inset_2px_0_0_var(--rx-focus-ring)]'
  return (
    <TableRow
      id={domId}
      ref={measure}
      data-index={index}
      data-row-id={rowId}
      data-tone={tone}
      data-selected={selected ? 'true' : undefined}
      data-hovered={hovered ? 'true' : undefined}
      aria-rowindex={index + 2}
      aria-selected={selected}
      aria-expanded={expanded}
      style={height === undefined ? undefined : { height }}
      className={cn(
        'cursor-default hover:bg-rx-hover data-[hovered=true]:bg-rx-hover data-[selected=true]:bg-rx-hover',
        tone === 'wait' && 'text-wait',
      )}
      onClick={() => {
        onClick(rowId)
      }}
      onMouseEnter={() => {
        onEnter(rowId)
      }}
    >
      {span != null ? <TableCell colSpan={columns.length} className={cn(accent)}>{span}</TableCell> : columns.map((column, i) => (
        <TableCell
          key={column.id}
          className={cn(
            column.align === 'right' && 'text-right',
            // Selected: a 2px white accent on the left edge. An error row
            // carries a faint red one there instead (a subtle marker), unless selected.
            // While the grid shows its focus ring, the viewport widens both to 4px (below).
            i === 0 && accent,
            i === 0 && !selected && tone === 'error' && 'shadow-[inset_2px_0_0_color-mix(in_srgb,var(--rx-bad)_55%,transparent)]',
          )}
        >
          {column.renderCell(row)}
        </TableCell>
      ))}
    </TableRow>
  )
}


function SortMark({ direction, sortable }: { direction: SortDirection | false; sortable: boolean }) {
  if (!sortable) return null
  if (direction === false) {
    return (
      <span aria-hidden className="text-rx-dim" data-slot="sort-mark">
        ↕
      </span>
    )
  }
  return (
    <span aria-hidden className="text-rx-fg" data-slot="sort-mark">
      {direction === 'desc' ? '↓' : '↑'}
    </span>
  )
}

export function Table<Row extends RowData>(props: TableProps<Row>) {
  const { columns, rows, getRowId, virtualize = false, rowTone, emptyMessage, loading = false, error = null, rowHeight = TABLE_ROW_HEIGHT } = props
  const uid = useId()
  const scrollRef = useRef<HTMLDivElement>(null)

  // ---- sorting -------------------------------------------------------------------------------
  const [ownSort, setOwnSort] = useState<SortState | undefined>(undefined)
  const sort = props.sort ?? ownSort
  const sorting = useMemo<SortingState>(() => (sort === undefined ? [] : [{ id: sort.columnId, desc: sort.direction === 'desc' }]), [sort])

  const columnDefs = useMemo<ColumnDef<Features, Row>[]>(() => {
    const byKey: SortFn<Features, Row> = (a, b, id) => compareSortKeys(a.getValue<string | number>(id), b.getValue<string | number>(id))
    return columns.map((column) => ({
      id: column.id,
      accessorFn: (row: Row) => column.sortKey?.(row) ?? undefined,
      enableSorting: canSort(column),
      sortUndefined: 'last',
      sortFn: byKey,
    }))
  }, [columns])

  // A table with no sortable column keeps the caller's order and skips the sort model, whose row
  // objects cost too much to rebuild each time a long table pages more rows in.
  const orderable = columns.some(canSort)
  const table = useTable<Features, Row, { sorting: SortingState }>(
    {
      features: FEATURES,
      columns: columnDefs,
      data: orderable ? rows : NO_ROWS,
      getRowId: (row: Row) => getRowId(row),
      state: { sorting },
      enableMultiSort: false,
      enableSortingRemoval: false,
    },
    (state) => ({ sorting: state.sorting }),
  )
  const asGiven = useMemo(() => (orderable ? NO_ROWS : rows.map((original) => ({ id: getRowId(original), original }))), [orderable, rows, getRowId])
  const sortedRows: readonly { readonly id: string; readonly original: Row }[] = orderable ? table.getRowModel().rows : asGiven

  const requestSort = (column: TableColumn<Row>) => {
    if (!canSort(column)) return
    const next = nextSort(sort, column, rows.find((row) => column.sortKey?.(row) != null))
    if (props.sort === undefined) setOwnSort(next)
    props.onSortChange?.(next.columnId, next.direction)
  }

  // ---- selection -----------------------------------------------------------------------------
  const [active, setActive] = useState<string | null>(props.selectedRowId ?? null)
  const [seenSelected, setSeenSelected] = useState(props.selectedRowId)
  if (seenSelected !== props.selectedRowId) {
    // The caller moved the selection: follow it (React's "adjust state on a prop change" pattern).
    setSeenSelected(props.selectedRowId)
    setActive(props.selectedRowId ?? null)
  }
  const indexById = useMemo(() => new Map(sortedRows.map((r, i) => [r.id, i])), [sortedRows])
  const activeIndex = active === null ? -1 : (indexById.get(active) ?? -1)

  // ---- virtual rows --------------------------------------------------------------------------
  // Stable, because the virtualizer recomputes every row when this function changes.
  const getItemKey = useCallback((i: number) => sortedRows[i]?.id ?? i, [sortedRows])
  const sizeOf = (i: number): number => {
    const row = sortedRows[i]?.original
    return row === undefined ? rowHeight : (props.rowHeightOf?.(row) ?? rowHeight)
  }
  const virtualizer = useVirtualizer({
    count: sortedRows.length,
    enabled: virtualize,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => sizeOf(i),
    getItemKey,
    overscan: OVERSCAN,
    paddingStart: TABLE_HEADER_HEIGHT,
    scrollPaddingStart: TABLE_HEADER_HEIGHT,
    // The first render has no measured viewport. A guess at one puts the spacers in the page, so
    // the content is already tall enough when the virtualizer scrolls to the offset.
    ...(props.initialScrollTop === undefined || props.initialScrollTop === 0 ? {} : { initialOffset: props.initialScrollTop, initialRect: { width: 0, height: window.innerHeight } }),
  })

  // Callbacks the memoized rows hold: stable identities that read the latest props through a ref.
  const latest = useRef({ props, sortedRows, indexById })
  latest.current = { props, sortedRows, indexById }
  const onRowClickId = useCallback((rowId: string) => {
    setActive(rowId)
    const { props: p, sortedRows: list, indexById: ids } = latest.current
    const row = list[ids.get(rowId) ?? -1]
    if (row !== undefined) p.onRowClick?.(row.original)
  }, [])
  const onRowEnterId = useCallback((rowId: string) => {
    const { props: p, sortedRows: list, indexById: ids } = latest.current
    const row = list[ids.get(rowId) ?? -1]
    if (row !== undefined) p.onRowHover?.(row.original)
  }, [])

  const scrollToRow = (index: number, align: 'auto' | 'center' = 'auto') => {
    if (virtualize) {
      virtualizer.scrollToIndex(index, { align })
      return
    }
    document.getElementById(`${uid}-r${String(index)}`)?.scrollIntoView({ block: align === 'center' ? 'center' : 'nearest' })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    // Keys bubble here from a sort button or a control in a cell, which keep their own.
    if (event.target !== event.currentTarget) return
    const count = sortedRows.length
    if (count === 0 || loading) return
    const page = Math.max(1, Math.floor(((scrollRef.current?.clientHeight ?? 0) - TABLE_HEADER_HEIGHT) / rowHeight) - 1)
    let next: number
    switch (event.key) {
      case 'ArrowDown':
        next = activeIndex < 0 ? 0 : Math.min(count - 1, activeIndex + 1)
        break
      case 'ArrowUp':
        next = activeIndex < 0 ? 0 : Math.max(0, activeIndex - 1)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = count - 1
        break
      case 'PageDown':
        next = Math.min(count - 1, Math.max(0, activeIndex) + page)
        break
      case 'PageUp':
        next = Math.max(0, activeIndex - page)
        break
      case 'Enter': {
        const row = sortedRows[activeIndex]
        if (row === undefined) return
        event.preventDefault()
        props.onRowClick?.(row.original)
        return
      }
      default:
        return
    }
    event.preventDefault()
    const row = sortedRows[next]
    if (row === undefined) return
    setActive(row.id)
    scrollToRow(next)
    props.onRowSelect?.(row.original)
  }

  // ---- a caller's scrolling and paging -------------------------------------------------------
  const scrollKey = props.scrollTo?.key
  useEffect(() => {
    const to = latest.current.props.scrollTo
    if (to != null) scrollToRow(to.index, to.align)
    // Only a new key scrolls, so a reader who scrolled away is not pulled back.
  }, [scrollKey])

  // ---- render --------------------------------------------------------------------------------
  const items = virtualize ? virtualizer.getVirtualItems() : []
  const first = items[0]
  const last = items[items.length - 1]
  const lastIndex = last?.index
  useEffect(() => {
    if (lastIndex !== undefined) latest.current.props.onLastVisible?.(lastIndex)
  }, [lastIndex])
  const padTop = first === undefined ? 0 : first.start - TABLE_HEADER_HEIGHT
  const padBottom = last === undefined ? 0 : virtualizer.getTotalSize() - last.end
  const visible = virtualize ? items.map((item) => item.index) : sortedRows.map((_, i) => i)
  const showRows = !loading && sortedRows.length > 0

  const renderRow = (index: number) => {
    const row = sortedRows[index]
    if (row === undefined) return null
    return (
      <RowView
        key={row.id}
        row={row.original}
        rowId={row.id}
        domId={`${uid}-r${String(index)}`}
        index={index}
        columns={columns}
        tone={rowTone?.(row.original) ?? 'default'}
        selected={row.id === active}
        hovered={props.hoveredRowId != null && row.id === props.hoveredRowId}
        height={props.rowHeightOf?.(row.original) ?? props.rowHeight}
        span={props.renderSpan?.(row.original)}
        expanded={props.rowExpanded?.(row.original)}
        measure={virtualize && props.fixedRows !== true ? virtualizer.measureElement : undefined}
        onClick={onRowClickId}
        onEnter={onRowEnterId}
      />
    )
  }

  return (
    <div
      ref={scrollRef}
      data-slot="table-viewport"
      className={cn(
        // overscroll-contain: a wheel past either end stays in the table instead of scrolling the
        // screen around it (the table check caught the window moving at the bottom).
        'relative h-full w-full overflow-auto overscroll-contain bg-rx-panel',
        'has-[table:focus-visible]:outline-2 has-[table:focus-visible]:-outline-offset-2 has-[table:focus-visible]:outline-solid has-[table:focus-visible]:outline-rx-focus',
        // The 2px focus ring is drawn inside the viewport, over the rows' left 2px, where the
        // selected and error markers sit. While it shows, those markers widen to 4px so 2px stays
        // visible beside the ring; otherwise a keyboard-selected row looks merely hovered.
        '[&:has(table:focus-visible)_tr[data-selected=true]>td:first-child]:shadow-[inset_4px_0_0_var(--rx-focus-ring)]',
        '[&:has(table:focus-visible)_tr[data-tone=error]:not([data-selected])>td:first-child]:shadow-[inset_4px_0_0_color-mix(in_srgb,var(--rx-bad)_55%,transparent)]',
      )}
      style={{ scrollPaddingTop: TABLE_HEADER_HEIGHT }}
      onMouseLeave={() => {
        props.onRowHover?.(null)
      }}
      onScroll={(event) => {
        props.onScroll?.(event.currentTarget.scrollTop)
      }}
    >
      <ShadcnTable
        role="grid"
        aria-rowcount={sortedRows.length + 1}
        aria-colcount={columns.length}
        aria-busy={loading ? true : undefined}
        aria-activedescendant={showRows && activeIndex >= 0 ? `${uid}-r${String(activeIndex)}` : undefined}
        tabIndex={showRows ? 0 : -1}
        data-focus-key={showRows ? props.focusKey : undefined}
        className="outline-none"
        data-virtual={virtualize ? 'true' : undefined}
        onKeyDown={onKeyDown}
      >
        <colgroup>
          {columns.map((column) => (
            <col key={column.id} style={column.width === undefined ? undefined : { width: column.width }} />
          ))}
        </colgroup>
        <TableHeader>
          <TableRow aria-rowindex={1}>
            {columns.map((column) => {
              const sortable = canSort(column)
              const direction = sort?.columnId === column.id ? sort.direction : false
              const ariaSort = direction === false ? (sortable ? 'none' : undefined) : direction === 'asc' ? 'ascending' : 'descending'
              return (
                <TableHead key={column.id} aria-sort={ariaSort} data-column-id={column.id} className={cn(column.align === 'right' && 'text-right')}>
                  {sortable ? (
                    <button
                      type="button"
                      data-slot="sort-button"
                      className={cn(
                        'inline-flex max-w-full cursor-pointer items-center gap-[4px] rounded-sm border-0 bg-transparent p-0 font-[inherit] text-[length:inherit] text-inherit hover:text-rx-fg',
                        'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-rx-focus',
                        direction !== false && 'text-rx-fg',
                      )}
                      onClick={() => {
                        requestSort(column)
                      }}
                    >
                      <span className="truncate">{column.header}</span>
                      <SortMark direction={direction} sortable />
                    </button>
                  ) : (
                    column.header
                  )}
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        <TableBody
          // Off the rows but still over the table: the sticky header, or the space below the last row.
          onMouseLeave={() => {
            props.onRowHover?.(null)
          }}
        >
          {loading
            ? Array.from({ length: TABLE_LOADING_ROWS }, (_, i) => (
                <TableRow key={i} data-slot="table-loading-row" aria-hidden>
                  {columns.map((column) => (
                    <TableCell key={column.id} className={cn(column.align === 'right' && 'text-right')}>
                      <span className="inline-block h-[10px] w-3/4 rounded-sm bg-rx-hover align-middle" />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            : null}
          {showRows && padTop > 0 ? (
            <tr role="presentation" aria-hidden data-slot="table-spacer" style={{ height: padTop }}>
              <td colSpan={columns.length} className="p-0" />
            </tr>
          ) : null}
          {showRows ? visible.map(renderRow) : null}
          {showRows && padBottom > 0 ? (
            <tr role="presentation" aria-hidden data-slot="table-spacer" style={{ height: padBottom }}>
              <td colSpan={columns.length} className="p-0" />
            </tr>
          ) : null}
        </TableBody>
      </ShadcnTable>
      {error !== null && error !== '' ? (
        <div
          role="alert"
          data-slot="table-error"
          className="sticky bottom-0 mx-[10px] my-[8px] border border-bad bg-rx-panel px-[10px] py-[6px] font-mono text-data text-bad"
        >
          {error}
        </div>
      ) : null}
      {!loading && sortedRows.length === 0 ? (
        <div
          data-slot="table-empty"
          className="absolute inset-x-0 bottom-0 flex items-center justify-center font-mono text-data text-rx-dim"
          style={{ top: TABLE_HEADER_HEIGHT }}
        >
          {emptyMessage}
        </div>
      ) : null}
    </div>
  )
}
