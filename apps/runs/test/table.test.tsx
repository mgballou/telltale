// @vitest-environment jsdom
// Table. The real check is `node scripts/app-check.mjs table`
// against the built Windows app (frame rate, real pointer, WebView2 layout); these cover the parts
// in jsdom, which has no layout, so the virtual tests give the viewport and rows a size by hand.

import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TABLE_LOADING_ROWS, Table, compareSortKeys, nextSort, type SortDirection, type TableColumn } from '../src/components/table/table'
import { RUN_COLUMNS, STEP_COLUMNS, STEP_ROW_COUNT, tableTabStops } from '../src/routes/gallery-ids'
import { makeRuns, makeSteps } from '../src/routes/gallery-table-data'

const APP = resolve(import.meta.dirname, '..')
const TABLE_DIR = resolve(APP, 'src/components/table')

afterEach(() => {
  cleanup()
})

// jsdom implements neither; Table calls them to keep the selected row in view.
beforeAll(() => {
  Element.prototype.scrollIntoView = function scrollIntoView() {
    // No layout to scroll.
  }
  Element.prototype.scrollTo = function scrollTo(this: Element, options?: ScrollToOptions | number) {
    if (typeof options === 'object' && options.top !== undefined) this.scrollTop = options.top
    this.dispatchEvent(new Event('scroll'))
  }
})

interface Item {
  readonly id: string
  readonly name: string
  readonly tokens: number
  readonly kind?: 'wait' | 'error'
}

const ITEMS: readonly Item[] = [
  { id: 'a', name: 'read sender.ts', tokens: 1842 },
  { id: 'b', name: 'edit retry.ts', tokens: 9317 },
  { id: 'c', name: 'pnpm test webhooks', tokens: 12904, kind: 'error' },
  { id: 'd', name: 'waited on you 1m 12s', tokens: 0, kind: 'wait' },
  { id: 'e', name: 'add backoff', tokens: 6511 },
]

const COLUMNS: readonly TableColumn<Item>[] = [
  { id: 'name', header: 'summary', sortable: true, sortKey: (r) => r.name, renderCell: (r) => r.name },
  { id: 'tokens', header: 'tokens', align: 'right', width: '84px', sortable: true, sortKey: (r) => r.tokens, renderCell: (r) => String(r.tokens) },
  { id: 'note', header: 'note', renderCell: () => '' },
]

const tone = (r: Item) => (r.kind === 'wait' ? 'wait' : r.kind === 'error' ? 'error' : 'default')

/** The data rows' first-column text, top to bottom. */
function order(): string[] {
  return screen
    .getAllByRole('row')
    .filter((r) => r.hasAttribute('data-row-id'))
    .map((r) => r.getAttribute('data-row-id') ?? '')
}

function header(name: string): HTMLElement {
  return screen.getByRole('columnheader', { name: new RegExp(name) })
}

describe('restyled with tokens only', () => {
  it('hard-codes no color', () => {
    for (const file of readdirSync(TABLE_DIR).filter((f) => f.endsWith('.tsx'))) {
      const code = readFileSync(resolve(TABLE_DIR, file), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n')
      expect(code, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/)
    }
  })
})

describe('sort keys', () => {
  it('orders numbers by value and text naturally', () => {
    expect([10, 9, 100].sort(compareSortKeys)).toEqual([9, 10, 100])
    expect(['step 10', 'step 9', 'Step 1'].sort(compareSortKeys)).toEqual(['Step 1', 'step 9', 'step 10'])
  })

  it('starts a number column descending, a text column ascending, and reverses on the second click', () => {
    const [name, tokens] = COLUMNS
    if (name === undefined || tokens === undefined) throw new Error('columns')
    expect(nextSort(undefined, tokens, ITEMS[0])).toEqual({ columnId: 'tokens', direction: 'desc' })
    expect(nextSort(undefined, name, ITEMS[0])).toEqual({ columnId: 'name', direction: 'asc' })
    expect(nextSort({ columnId: 'tokens', direction: 'desc' }, tokens, ITEMS[0])).toEqual({ columnId: 'tokens', direction: 'asc' })
    expect(nextSort({ columnId: 'tokens', direction: 'asc' }, tokens, ITEMS[0])).toEqual({ columnId: 'tokens', direction: 'desc' })
  })
})

describe('Table sorts by one column', () => {
  it('sorts by a clicked header, reverses on a second click, and shows it in the header', async () => {
    const user = userEvent.setup()
    const onSortChange = vi.fn<(id: string, d: SortDirection) => void>()
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} emptyMessage="none" onSortChange={onSortChange} />)
    expect(order()).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(header('tokens').getAttribute('aria-sort')).toBe('none')
    expect(header('note').hasAttribute('aria-sort')).toBe(false)
    expect(within(header('note')).queryByRole('button')).toBeNull()

    await user.click(within(header('tokens')).getByRole('button'))
    expect(order()).toEqual(['c', 'b', 'e', 'a', 'd'])
    expect(header('tokens').getAttribute('aria-sort')).toBe('descending')
    expect(header('tokens').textContent).toContain('tokens↓')
    expect(onSortChange).toHaveBeenLastCalledWith('tokens', 'desc')

    await user.click(within(header('tokens')).getByRole('button'))
    expect(order()).toEqual(['d', 'a', 'e', 'b', 'c'])
    expect(header('tokens').getAttribute('aria-sort')).toBe('ascending')
    expect(header('tokens').textContent).toContain('tokens↑')

    await user.click(within(header('summary')).getByRole('button'))
    expect(order()).toEqual(['e', 'b', 'c', 'a', 'd'])
    expect(header('summary').getAttribute('aria-sort')).toBe('ascending')
    expect(header('tokens').getAttribute('aria-sort')).toBe('none')
    expect(header('tokens').textContent).toContain('tokens↕')
  })

  it('follows a controlled sort and only asks for changes', async () => {
    const user = userEvent.setup()
    function Controlled() {
      const [sort, setSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: 'tokens', direction: 'asc' })
      return (
        <>
          <span data-testid="sort">{`${sort.columnId} ${sort.direction}`}</span>
          <Table
            columns={COLUMNS}
            rows={ITEMS}
            getRowId={(r) => r.id}
            sort={sort}
            emptyMessage="none"
            onSortChange={(columnId, direction) => {
              setSort({ columnId, direction })
            }}
          />
        </>
      )
    }
    render(<Controlled />)
    expect(order()).toEqual(['d', 'a', 'e', 'b', 'c'])
    await user.click(within(header('tokens')).getByRole('button'))
    expect(screen.getByTestId('sort').textContent).toContain('tokens desc')
    expect(order()).toEqual(['c', 'b', 'e', 'a', 'd'])
  })

  it('a controlled sort without a handler stays put', async () => {
    const user = userEvent.setup()
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} sort={{ columnId: 'tokens', direction: 'asc' }} emptyMessage="none" />)
    await user.click(within(header('tokens')).getByRole('button'))
    expect(order()).toEqual(['d', 'a', 'e', 'b', 'c'])
  })

  it('aligns number columns right, header and cells', () => {
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} emptyMessage="none" />)
    expect(header('tokens').classList.contains('text-right')).toBe(true)
    expect(header('summary').classList.contains('text-right')).toBe(false)
    const cell = screen.getByText('12904').closest('td')
    expect(cell?.classList.contains('text-right')).toBe(true)
    expect(screen.getByText('pnpm test webhooks').closest('td')?.classList.contains('text-right')).toBe(false)
    const cols = document.querySelectorAll('col')
    expect(cols[1]?.getAttribute('style')).toContain('width: 84px')
  })
})

describe('Table keyboard and pointer', () => {
  it('moves the selected row with the arrow keys and fires the row action on Enter', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn<(r: Item) => void>()
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} emptyMessage="none" onRowClick={onRowClick} />)
    const grid = screen.getByRole('grid')
    expect(grid.getAttribute('aria-rowcount')).toBe('6')
    await user.click(within(header('tokens')).getByRole('button'))
    grid.focus()
    const selected = () => screen.getAllByRole('row').find((r) => r.getAttribute('aria-selected') === 'true')?.getAttribute('data-row-id')
    expect(selected()).toBeUndefined()
    await user.keyboard('{ArrowDown}')
    expect(selected()).toBe('c')
    await user.keyboard('{ArrowDown}{ArrowDown}')
    expect(selected()).toBe('e')
    await user.keyboard('{ArrowUp}')
    expect(selected()).toBe('b')
    expect(grid.getAttribute('aria-activedescendant')).toBe(screen.getAllByRole('row').find((r) => r.getAttribute('data-row-id') === 'b')?.id)
    await user.keyboard('{Enter}')
    expect(onRowClick).toHaveBeenCalledTimes(1)
    expect(onRowClick.mock.calls[0]?.[0].id).toBe('b')
    await user.keyboard('{End}')
    expect(selected()).toBe('d')
    await user.keyboard('{ArrowDown}')
    expect(selected()).toBe('d')
    await user.keyboard('{Home}')
    expect(selected()).toBe('c')
    await user.keyboard('{ArrowUp}')
    expect(selected()).toBe('c')
  })

  it('leaves every key to a focused sort button, so Enter and Space sort and no key moves the selection', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn<(r: Item) => void>()
    const onRowSelect = vi.fn<(r: Item) => void>()
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} selectedRowId="b" emptyMessage="none" onRowClick={onRowClick} onRowSelect={onRowSelect} />)
    const button = within(header('tokens')).getByRole('button')
    button.focus()
    await user.keyboard('{Enter}')
    expect(header('tokens').getAttribute('aria-sort')).toBe('descending')
    await user.keyboard(' ')
    expect(header('tokens').getAttribute('aria-sort')).toBe('ascending')
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp', 'Enter']) {
      expect(fireEvent.keyDown(button, { key }), `${key} keeps its default`).toBe(true)
    }
    expect(screen.getByText('edit retry.ts').closest('tr')?.getAttribute('aria-selected')).toBe('true')
    expect(onRowSelect).not.toHaveBeenCalled()
    expect(onRowClick).not.toHaveBeenCalled()
  })

  it('leaves every key to a focused control in a cell', async () => {
    const user = userEvent.setup()
    const onPress = vi.fn<(id: string) => void>()
    const onRowSelect = vi.fn<(r: Item) => void>()
    const columns: TableColumn<Item>[] = [{ id: 'act', header: 'act', renderCell: (r) => <button type="button" onClick={() => { onPress(r.id) }}>{r.name}</button> }]
    render(<Table columns={columns} rows={ITEMS} getRowId={(r) => r.id} selectedRowId="b" emptyMessage="none" onRowSelect={onRowSelect} />)
    screen.getByRole('button', { name: 'add backoff' }).focus()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onRowSelect).not.toHaveBeenCalled()
    expect(onPress.mock.calls).toEqual([['e']])
  })

  it('a click selects the row and fires the row action', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn<(r: Item) => void>()
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} emptyMessage="none" onRowClick={onRowClick} />)
    await user.click(screen.getByText('edit retry.ts'))
    expect(onRowClick.mock.calls[0]?.[0].id).toBe('b')
    expect(screen.getByText('edit retry.ts').closest('tr')?.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('edit retry.ts').closest('tr')?.firstElementChild?.className).toContain('shadow-[inset_2px_0_0_var(--rx-focus-ring)]')
  })

  it('follows selectedRowId when the caller moves it', () => {
    const { rerender } = render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} selectedRowId="a" emptyMessage="none" />)
    expect(screen.getByText('read sender.ts').closest('tr')?.getAttribute('aria-selected')).toBe('true')
    rerender(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} selectedRowId="e" emptyMessage="none" />)
    expect(screen.getByText('read sender.ts').closest('tr')?.getAttribute('aria-selected')).toBe('false')
    expect(screen.getByText('add backoff').closest('tr')?.getAttribute('aria-selected')).toBe('true')
  })

  it('reports hover and lights the hovered row from outside', () => {
    const onRowHover = vi.fn<(r: Item | null) => void>()
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} hoveredRowId="e" emptyMessage="none" onRowHover={onRowHover} />)
    expect(screen.getByText('add backoff').closest('tr')?.getAttribute('data-hovered')).toBe('true')
    const row = screen.getByText('edit retry.ts').closest('tr')
    if (row === null) throw new Error('row')
    fireEvent.mouseEnter(row)
    expect(onRowHover).toHaveBeenLastCalledWith(ITEMS[1])
    const viewport = document.querySelector('[data-slot="table-viewport"]')
    if (viewport === null) throw new Error('viewport')
    fireEvent.mouseLeave(viewport)
    expect(onRowHover).toHaveBeenLastCalledWith(null)
  })
})

describe('rows with no figure', () => {
  it('stay last both ways, and do not decide which way a column first sorts', async () => {
    const user = userEvent.setup()
    const columns: TableColumn<Item>[] = [{ id: 'tokens', header: 'tokens', sortable: true, sortKey: (r) => (r.kind === undefined ? r.tokens : null), renderCell: (r) => r.name }]
    render(<Table columns={columns} rows={[...ITEMS].reverse().slice(1)} getRowId={(r) => r.id} emptyMessage="none" />)
    await user.click(within(header('tokens')).getByRole('button'))
    expect(header('tokens').getAttribute('aria-sort')).toBe('descending')
    expect(order()).toEqual(['b', 'a', 'd', 'c'])
    await user.click(within(header('tokens')).getByRole('button'))
    expect(order()).toEqual(['a', 'b', 'd', 'c'])
  })
})

describe('Table states', () => {
  it('paints a wait row red with no dot, and marks an error row', () => {
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} rowTone={tone} emptyMessage="none" />)
    const wait = screen.getByText('waited on you 1m 12s').closest('tr')
    expect(wait?.getAttribute('data-tone')).toBe('wait')
    expect(wait?.classList.contains('text-wait')).toBe(true)
    const error = screen.getByText('pnpm test webhooks').closest('tr')
    expect(error?.getAttribute('data-tone')).toBe('error')
    expect(error?.firstElementChild?.className).toContain('shadow-[inset_2px_0_0_color-mix(in_srgb,var(--rx-bad)_55%,transparent)]')
  })

  it('shows placeholder bars while loading and is no Tab stop', () => {
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} loading emptyMessage="none" />)
    expect(document.querySelectorAll('[data-slot="table-loading-row"]')).toHaveLength(TABLE_LOADING_ROWS)
    expect(screen.getByRole('grid').getAttribute('aria-busy')).toBe('true')
    expect(screen.getByRole('grid').getAttribute('tabindex')).toBe('-1')
    expect(order()).toEqual([])
  })

  it('centers the empty message', () => {
    render(<Table columns={COLUMNS} rows={[]} getRowId={(r) => r.id} emptyMessage="No runs in this time range." />)
    expect(screen.getByText('No runs in this time range.').getAttribute('data-slot')).toBe('table-empty')
    expect(screen.getByRole('grid').getAttribute('tabindex')).toBe('-1')
  })

  it('shows an error bar beside the rows it has', () => {
    render(<Table columns={COLUMNS} rows={ITEMS} getRowId={(r) => r.id} error="Could not read steps 81 to 160." emptyMessage="none" />)
    expect(screen.getByRole('alert').textContent).toContain('Could not read steps 81 to 160.')
    expect(order()).toHaveLength(5)
  })
})

describe('virtual rows', () => {
  const VIEW = 480
  const ROW = 30
  beforeEach(() => {
    // jsdom has no layout: give the viewport a height and each row 30px, as WebView2 would.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('data-slot') === 'table-viewport' ? VIEW : ROW
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(820)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('data-slot') === 'table-viewport' ? VIEW : ROW
    })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const h = this.getAttribute('data-slot') === 'table-viewport' ? VIEW : ROW
      return { x: 0, y: 0, top: 0, left: 0, right: 820, bottom: h, width: 820, height: h, toJSON: () => ({}) }
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const steps = makeSteps(STEP_ROW_COUNT)
  const columns: TableColumn<(typeof steps)[number]>[] = [
    { id: 'sequence', header: '#', align: 'right', sortable: true, sortKey: (s) => s.order, renderCell: (s) => String(s.sequence ?? '—') },
    { id: 'tokens', header: 'tokens', align: 'right', sortable: true, sortKey: (s) => s.tokens ?? -1, renderCell: (s) => String(s.tokens ?? '—') },
    { id: 'summary', header: 'summary', renderCell: (s) => s.summary },
  ]

  function Steps({ onRowClick }: { onRowClick?: (id: string) => void }) {
    return (
      <div style={{ height: VIEW }}>
        <Table
          columns={columns}
          rows={steps}
          getRowId={(s) => s.id}
          virtualize
          emptyMessage="none"
          {...(onRowClick !== undefined ? { onRowClick: (s: (typeof steps)[number]) => { onRowClick(s.id) } } : {})}
        />
      </div>
    )
  }

  it('renders a window of the 3,120 rows and pads the rest', () => {
    render(<Steps />)
    expect(screen.getByRole('grid').getAttribute('aria-rowcount')).toBe(String(STEP_ROW_COUNT + 1))
    const rendered = order()
    expect(rendered.length).toBeGreaterThan(10)
    expect(rendered.length).toBeLessThan(60)
    expect(rendered[0]).toBe(steps[0]?.id)
    const spacer = document.querySelector('[data-slot="table-spacer"]')
    expect(spacer?.getAttribute('style')).toMatch(/height: \d{5,}px/)
  })

  it('End selects the last of 3,120 rows, scrolling there renders it, and Enter fires its action', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn<(id: string) => void>()
    render(<Steps onRowClick={onRowClick} />)
    const grid = screen.getByRole('grid')
    grid.focus()
    await user.keyboard('{End}')
    expect(grid.getAttribute('aria-activedescendant')).toMatch(new RegExp(`r${String(STEP_ROW_COUNT - 1)}$`))
    // jsdom does not run the virtualizer's scroll, so scroll the viewport to the bottom by hand.
    const viewport = document.querySelector('[data-slot="table-viewport"]')
    if (viewport === null) throw new Error('viewport')
    act(() => {
      viewport.scrollTop = 28 + STEP_ROW_COUNT * ROW - VIEW
      viewport.dispatchEvent(new Event('scroll'))
    })
    const lastId = steps[steps.length - 1]?.id ?? ''
    const last = document.querySelector(`tr[data-row-id="${lastId}"]`)
    expect(last?.getAttribute('aria-selected')).toBe('true')
    expect(last?.getAttribute('aria-rowindex')).toBe(String(STEP_ROW_COUNT + 1))
    expect(order().length).toBeLessThan(60)
    await user.keyboard('{Enter}')
    expect(onRowClick).toHaveBeenCalledWith(lastId)
  })

  it('sorts all 3,120 rows, not just the rendered window', async () => {
    const user = userEvent.setup()
    render(<Steps />)
    await user.click(within(header('tokens')).getByRole('button'))
    const max = Math.max(...steps.map((s) => s.tokens ?? -1))
    expect(order()[0]).toBe(steps.find((s) => s.tokens === max)?.id)
  })
})

describe('gallery data', () => {
  it('has 3,120 steps with waits that carry no number, cost or tool', () => {
    const steps = makeSteps(STEP_ROW_COUNT)
    expect(steps).toHaveLength(3443)
    const waits = steps.filter((s) => s.kind === 'wait')
    expect(waits.length).toBeGreaterThan(20)
    for (const w of waits) expect([w.sequence, w.tool, w.tokens, w.costShare]).toEqual([null, null, null, null])
    expect(steps.some((s) => s.kind === 'step' && s.costShare === null)).toBe(true)
    expect(makeSteps(STEP_ROW_COUNT)).toEqual(steps)
  })

  it('has runs with one partly and one wholly unpriced', () => {
    const runs = makeRuns(48)
    expect(runs[0]?.title).toBe('Add retry to webhook sender')
    expect(runs.filter((r) => r.cost.kind === 'unpriced')).toHaveLength(2)
  })

  it('lists every sortable header and every grid with rows as a Tab stop', () => {
    const sortable = (cols: typeof RUN_COLUMNS) => cols.filter((c) => c.sortable === true).length
    expect(tableTabStops()).toHaveLength(sortable(RUN_COLUMNS) + 1 + sortable(STEP_COLUMNS) + 1 + 1)
  })
})
