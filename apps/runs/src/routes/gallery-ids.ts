// The gallery's plan as plain data. `gallery.tsx` renders from it, and
// `scripts/app-check/checks/gallery.ts` imports it under Windows Node to know what to screenshot,
// which states to force and the Tab order to expect. Keep it free of React and browser calls.

export const GALLERY_ROUTE = '#/gallery'

/** A state the gallery shows side by side. `hover` and `focus` are forced by the check over CDP. */
export type GalleryState = 'default' | 'hover' | 'focus' | 'active' | 'disabled' | 'loading'

export const BUTTON_STATES: readonly GalleryState[] = ['default', 'hover', 'focus', 'active', 'disabled', 'loading']

export interface ButtonRow {
  readonly id: string
  readonly caption: string
  readonly variant: 'default' | 'ghost' | 'icon' | 'danger'
  readonly size: 'sm' | 'md'
  readonly text: string
  readonly leadingIcon?: string
  readonly trailingCount?: number
  readonly ariaLabel?: string
}

// Labels from the app's screens: `+ Add folder`, `Rescan all`, `Sources (4)`, `Reset`, `||`,
// `1×`, and a destructive confirm.
export const BUTTON_ROWS: readonly ButtonRow[] = [
  { id: 'add', caption: 'default · md', variant: 'default', size: 'md', text: 'Add folder', leadingIcon: '+' },
  { id: 'sources', caption: 'trailingCount', variant: 'default', size: 'md', text: 'Sources', trailingCount: 4 },
  { id: 'reset', caption: 'ghost · sm', variant: 'ghost', size: 'sm', text: 'Reset' },
  { id: 'speed', caption: 'default · sm', variant: 'default', size: 'sm', text: '1×' },
  { id: 'pause', caption: 'icon · md', variant: 'icon', size: 'md', text: '||', ariaLabel: 'Pause' },
  { id: 'close', caption: 'icon · sm', variant: 'icon', size: 'sm', text: '×', ariaLabel: 'Close' },
  { id: 'remove', caption: 'danger · md', variant: 'danger', size: 'md', text: 'Remove source' },
]

export function buttonId(row: string, state: GalleryState): string {
  return `btn-${row}-${state}`
}

export interface InputCell {
  readonly id: string
  readonly caption: string
  readonly size: 'sm' | 'md'
  readonly value: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly invalid?: boolean
  /** Forced by the check: hover or focus. */
  readonly force?: 'hover' | 'focus'
}

// The exclusion pattern box, the inline label editor and the search box.
export const INPUT_CELLS: readonly InputCell[] = [
  { id: 'in-md-default', caption: 'default', size: 'md', value: '', placeholder: 'node_modules, .env' },
  { id: 'in-md-hover', caption: 'hover', size: 'md', value: '', placeholder: 'node_modules, .env', force: 'hover' },
  { id: 'in-md-focus', caption: 'focus', size: 'md', value: 'secrets/', force: 'focus' },
  { id: 'in-md-filled', caption: 'filled', size: 'md', value: 'retry webhook' },
  { id: 'in-md-disabled', caption: 'disabled', size: 'md', value: 'node_modules', disabled: true },
  { id: 'in-md-invalid', caption: 'invalid', size: 'md', value: '**/[', invalid: true },
  { id: 'in-sm-default', caption: 'default', size: 'sm', value: 'dana-mbp' },
  { id: 'in-sm-focus', caption: 'focus', size: 'sm', value: 'ci-vm-02', force: 'focus' },
  { id: 'in-sm-invalid', caption: 'invalid', size: 'sm', value: '', placeholder: 'label', invalid: true },
]

/** Element selectors the check forces into a pseudo state before the screenshots. */
export interface ForcedState {
  readonly selector: string
  readonly pseudo: 'hover' | 'focus' | 'focus-visible'
}

export function forcedStates(): ForcedState[] {
  const out: ForcedState[] = []
  for (const row of BUTTON_ROWS) {
    out.push({ selector: `[data-gallery-id="${buttonId(row.id, 'hover')}"] > button`, pseudo: 'hover' })
    out.push({ selector: `[data-gallery-id="${buttonId(row.id, 'focus')}"] > button`, pseudo: 'focus-visible' })
  }
  for (const cell of INPUT_CELLS) {
    if (cell.force === 'hover') out.push({ selector: `[data-gallery-id="${cell.id}"] > input`, pseudo: 'hover' })
    if (cell.force === 'focus') out.push({ selector: `[data-gallery-id="${cell.id}"] > input`, pseudo: 'focus' })
  }
  out.push({ selector: '[data-gallery-id="kh-esc-hover"] > button', pseudo: 'hover' })
  out.push({ selector: '[data-gallery-id="kh-esc-focus"] > button', pseudo: 'focus-visible' })
  // The forced tab row: `7d` hovered, `All` focused (24h disabled, 30d selected).
  out.push({ selector: '[data-gallery-id="tabs-states"] [role="tab"]:nth-child(2)', pseudo: 'hover' })
  out.push({ selector: '[data-gallery-id="tabs-states"] [role="tab"]:nth-child(4)', pseudo: 'focus-visible' })
  return out
}

/** Every Tab stop in the gallery, in document order. Disabled and loading controls are skipped,
 * and a tab list is one stop (its selected tab), as WAI-ARIA asks. */
export function expectedTabOrder(): string[] {
  const order: string[] = ['kb-press']
  for (const row of BUTTON_ROWS) {
    for (const state of BUTTON_STATES) {
      if (state === 'disabled' || state === 'loading') continue
      order.push(buttonId(row.id, state))
    }
  }
  order.push('kh-esc-default', 'kh-esc-hover', 'kh-esc-focus')
  order.push('tabs-topbar', 'tabs-states', 'tabs-drawer', 'tabs-inline')
  for (const cell of INPUT_CELLS) {
    if (cell.disabled !== true) order.push(cell.id)
  }
  order.push('modal-open-add', 'modal-open-remove')
  order.push(...tableTabStops())
  order.push(...railTabStops())
  order.push('date-range', 'compare-picker', 'compare-picker')
  return order
}

/** The gallery sections, top to bottom; the check screenshots each. */
export const GALLERY_SECTIONS = [
  'gallery-button',
  'gallery-badge-keyhint',
  'gallery-tabs',
  'gallery-input',
  'gallery-modal',
  'gallery-table',
  'gallery-checkbox',
  'gallery-rail',
  'gallery-picker',
] as const

// ---- Table -------------------------------------------------------------------------------

/** The longest run's step count. */
export const STEP_ROW_COUNT = 3443
export const RUN_ROW_COUNT = 48

export interface ColumnPlan {
  readonly id: string
  readonly header: string
  readonly align?: 'left' | 'right'
  readonly width?: string
  readonly sortable?: boolean
}

/** The runs table's columns. TITLE wraps to two lines and has no sort mark. */
export const RUN_COLUMNS: readonly ColumnPlan[] = [
  // Each fixed width fits its longest value or header plus 20px of padding, so TITLE keeps about
  // 200px, two lines of titles.
  { id: 'started', header: 'STARTED', width: '108px', sortable: true },
  { id: 'title', header: 'TITLE' },
  { id: 'model', header: 'MODEL', width: '116px', sortable: true },
  { id: 'source', header: 'SOURCE', width: '84px', sortable: true },
  { id: 'wall', header: 'WALL', align: 'right', width: '72px', sortable: true },
  { id: 'tokens', header: 'TOKENS', align: 'right', width: '80px', sortable: true },
  // Wide enough for the partial form, `$X+ (N unpriced)`.
  { id: 'cost', header: 'EST.$', align: 'right', width: '160px', sortable: true },
]

/** The Record step table's columns, lower case. */
export const STEP_COLUMNS: readonly ColumnPlan[] = [
  { id: 'sequence', header: '#', align: 'right', width: '64px', sortable: true },
  { id: 'time', header: 'time', width: '96px', sortable: true },
  { id: 'tool', header: 'tool', width: '112px', sortable: true },
  { id: 'cost', header: 'est. $', align: 'right', width: '84px', sortable: true },
  { id: 'tokens', header: 'tokens', align: 'right', width: '84px', sortable: true },
  { id: 'summary', header: 'summary' },
]

/** The loading, empty and error samples: four of the step columns, with no sort buttons. */
export const STATE_COLUMNS: readonly ColumnPlan[] = STEP_COLUMNS.filter((c) => ['sequence', 'tool', 'tokens', 'summary'].includes(c.id)).map(
  (c) => ({ ...c, sortable: false }),
)

/** The tables in the gallery's Table section, in document order, with their Tab stops:
 * each sortable header is a button, then the grid itself is one stop. A table with no rows is not a
 * stop. */
export const TABLE_CELLS = [
  { id: 'table-runs', columns: RUN_COLUMNS, focusable: true },
  { id: 'table-steps', columns: STEP_COLUMNS, focusable: true },
  { id: 'table-loading', columns: STATE_COLUMNS, focusable: false },
  { id: 'table-empty', columns: STATE_COLUMNS, focusable: false },
  { id: 'table-error', columns: STATE_COLUMNS, focusable: true },
] as const

export function tableTabStops(): string[] {
  const out: string[] = []
  for (const cell of TABLE_CELLS) {
    for (const column of cell.columns) if (column.sortable === true) out.push(cell.id)
    if (cell.focusable) out.push(cell.id)
  }
  return out
}

// ---- Checkbox, Tooltip and LegendRail ---------------------------------------------------

export interface CheckboxCell {
  readonly id: string
  readonly caption: string
  readonly label: string
  readonly checked: boolean
  readonly indeterminate?: boolean
  readonly disabled?: boolean
  readonly trailingCount?: number
  readonly description?: string
}

/** Source rows and the storage setting. */
export const CHECKBOX_CELLS: readonly CheckboxCell[] = [
  { id: 'cb-checked', caption: 'checked', label: 'dana-mbp', checked: true, trailingCount: 402 },
  { id: 'cb-unchecked', caption: 'unchecked', label: 'raj-desktop', checked: false, trailingCount: 89 },
  { id: 'cb-zero', caption: 'empty count', label: 'team-export', checked: true, trailingCount: 0 },
  { id: 'cb-mixed', caption: 'indeterminate', label: 'All sources', checked: false, indeterminate: true },
  { id: 'cb-disabled', caption: 'disabled', label: 'ci-vm-02', checked: true, disabled: true, trailingCount: 318 },
  { id: 'cb-description', caption: 'description', label: 'Keep a copy in app storage', checked: true, description: 'Copies each log into the app folder, so a deleted log stays readable' },
]

export interface RailCell {
  readonly id: string
  readonly caption: string
  /** Its SOURCE rows, each one Tab stop. */
  readonly sources: number
}

export const RAIL_CELLS: readonly RailCell[] = [
  { id: 'rail-priced', caption: 'priced', sources: 4 },
  { id: 'rail-partial', caption: 'partial', sources: 2 },
  { id: 'rail-unmeasured', caption: 'unmeasured · error', sources: 1 },
  { id: 'rail-loading', caption: 'loading', sources: 0 },
  { id: 'rail-empty', caption: 'empty', sources: 2 },
]

export function railTabStops(): string[] {
  const out: string[] = []
  for (const cell of CHECKBOX_CELLS) if (cell.disabled !== true) out.push(cell.id)
  for (const cell of RAIL_CELLS) for (let i = 0; i < cell.sources; i += 1) out.push(cell.id)
  return out
}
