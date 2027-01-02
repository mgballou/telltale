// The primitives gallery: every state of Button, Badge, KeyHint, Tabs, Input and Modal on
// one route, for `node scripts/app-check.mjs gallery`; Table's (gallery-table.tsx), for
// `node scripts/app-check.mjs table`; and Checkbox, Tooltip and LegendRail (gallery-rail.tsx). It is for checks, not users: nothing in the top bar links here. Hover and focus cells look like their state only once the check forces it
// over CDP; the plan of cells lives in gallery-ids.ts so the check can read it. The bottom padding
// lets the check scroll each section to the top for its screenshot.
// Sample text is fictional.

import { useState, type ReactNode } from 'react'

import { Badge, type BadgeTone } from '@/components/primitives/badge'
import { Button } from '@/components/primitives/button'
import { Input } from '@/components/primitives/input'
import { KeyHint } from '@/components/primitives/key-hint'
import { Modal, ModalErrorBanner } from '@/components/primitives/modal'
import { Tabs, type TabItem } from '@/components/primitives/tabs'

import { searchKeys } from '@/lib/platform'
import { APP_NAME } from '../app-name'
import { PickerGallery } from '../compare/compare-picker'
import { CheckboxGallery, RailGallery } from './gallery-rail'
import { TableGallery } from './gallery-table'
import { BUTTON_ROWS, BUTTON_STATES, INPUT_CELLS, buttonId, type GalleryState } from './gallery-ids'

export { GALLERY_ROUTE } from './gallery-ids'

type Range = '24h' | '7d' | '30d' | 'All'
type DrawerTab = 'totals' | 'trends'
type Granularity = 'day' | 'week'

const RANGES: readonly TabItem<Range>[] = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: 'All', label: 'All' },
]
const RANGES_WITH_DISABLED: readonly TabItem<Range>[] = [{ value: '24h', label: '24h', disabled: true }, ...RANGES.slice(1)]
const DRAWER_TABS: readonly TabItem<DrawerTab>[] = [
  { value: 'totals', label: 'Totals & runs' },
  { value: 'trends', label: 'Trends' },
]
const GRANULARITY: readonly TabItem<Granularity>[] = [
  { value: 'day', label: 'per day' },
  { value: 'week', label: 'per week' },
]

const BADGES: readonly { tone: BadgeTone; label: string; detail?: string }[] = [
  { tone: 'neutral', label: 'unpriced' },
  { tone: 'neutral', label: 'api-billed' },
  { tone: 'neutral', label: 'scanning…' },
  { tone: 'ok', label: 'ok' },
  { tone: 'warning', label: '7 malformed lines', detail: '7 lines could not be parsed' },
  { tone: 'warning', label: 'recovered history' },
  { tone: 'error', label: 'missing folder' },
  { tone: 'error', label: 'unreadable', detail: '3 files could not be read' },
  { tone: 'good', label: '+18' },
]

function noop(): void {
  // Gallery cells show a state; pressing them does nothing.
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section data-testid={id} className="flex flex-col gap-[var(--rx-space-md)] border-b border-rx-border py-[var(--rx-space-lg)]">
      <h2 className="m-0 font-mono text-micro font-semibold tracking-wide text-rx-fg uppercase">{title}</h2>
      {children}
    </section>
  )
}

function Caption({ children }: { children: ReactNode }) {
  return <span className="font-mono text-micro font-normal text-rx-dim">{children}</span>
}

/** Wraps one control so the check can find it; primitives take no test ids of their own. */
function Cell({ id, children }: { id: string; children: ReactNode }) {
  return (
    <span data-gallery-id={id} className="inline-flex items-center">
      {children}
    </span>
  )
}

function ButtonGrid() {
  const flags = (state: GalleryState) => ({
    ...(state === 'active' ? { active: true } : {}),
    ...(state === 'disabled' ? { disabled: true } : {}),
    ...(state === 'loading' ? { loading: true } : {}),
  })
  return (
    <div className="grid grid-cols-[132px_repeat(6,minmax(0,1fr))] items-center gap-x-[var(--rx-space-md)] gap-y-[10px]">
      <span />
      {BUTTON_STATES.map((s) => (
        <Caption key={s}>{s}</Caption>
      ))}
      {BUTTON_ROWS.map((row) => (
        <div key={row.id} className="contents">
          <Caption>{row.caption}</Caption>
          {BUTTON_STATES.map((state) => (
            <div key={state}>
              <Cell id={buttonId(row.id, state)}>
                <Button
                  variant={row.variant}
                  size={row.size}
                  {...(row.leadingIcon !== undefined ? { leadingIcon: row.leadingIcon } : {})}
                  {...(row.trailingCount !== undefined ? { trailingCount: row.trailingCount } : {})}
                  {...(row.ariaLabel !== undefined ? { ariaLabel: row.ariaLabel } : {})}
                  {...flags(state)}
                  onClick={noop}
                >
                  {row.text}
                </Button>
              </Cell>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function KeyboardProbe() {
  const [presses, setPresses] = useState(0)
  return (
    <div className="flex items-center gap-[var(--rx-space-md)]">
      <Cell id="kb-press">
        <Button
          onClick={() => {
            setPresses((n) => n + 1)
          }}
        >
          Rescan all
        </Button>
      </Cell>
      <Caption>
        pressed <span data-testid="kb-press-count">{presses}</span> times (Enter and Space press it)
      </Caption>
    </div>
  )
}

function BadgeAndKeyHint() {
  return (
    <div className="grid grid-cols-2 gap-[var(--rx-space-lg)]">
      <div className="flex flex-col gap-[var(--rx-space-sm)]" data-testid="gallery-badges">
        {BADGES.map((b) => (
          <div key={b.label} className="grid grid-cols-[132px_1fr] items-center">
            <Caption>{b.tone}</Caption>
            <Badge label={b.label} tone={b.tone} {...(b.detail !== undefined ? { detailTooltip: b.detail } : {})} />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-[var(--rx-space-sm)]" data-testid="gallery-keyhints">
        <div className="grid grid-cols-[132px_1fr] items-center">
          <Caption>inline</Caption>
          <span className="flex items-center gap-[var(--rx-space-md)]">
            <KeyHint keys={searchKeys()} />
            <KeyHint keys="↵ open" />
          </span>
        </div>
        <div className="grid grid-cols-[132px_1fr] items-center">
          <Caption>inline · clickable</Caption>
          <span className="flex items-center gap-[var(--rx-space-md)]">
            {(['default', 'hover', 'focus'] as const).map((state) => (
              <span key={state} className="flex items-center gap-[var(--rx-space-xs)]">
                <Cell id={`kh-esc-${state}`}>
                  <KeyHint keys="Esc" label="Zoom out to all projects (Escape)" clickable onClick={noop} />
                </Cell>
                <Caption>{state}</Caption>
              </span>
            ))}
          </span>
        </div>
        <div className="mt-[var(--rx-space-xs)] flex h-[150px] flex-col items-end justify-between rounded-md border border-rx-border bg-rx-field p-[var(--rx-space-md)]">
          <span className="flex w-full items-center justify-between">
            <Caption>over a canvas</Caption>
            <KeyHint keys="F" label="billing-api · F to snap" variant="snapBadge" />
          </span>
          <KeyHint keys="zoom 3.4×" variant="hud" />
          <KeyHint keys="" label={`scroll to zoom · F snap · ${searchKeys()} search`} variant="hud" />
        </div>
      </div>
    </div>
  )
}

function TabRow({ id, caption, value, children }: { id: string; caption: string; value?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[132px_1fr_120px] items-center">
      <Caption>{caption}</Caption>
      <Cell id={id}>{children}</Cell>
      {value !== undefined ? (
        <Caption>
          value: <span data-testid={`${id}-value`}>{value}</span>
        </Caption>
      ) : (
        <span />
      )}
    </div>
  )
}

function TabsGallery() {
  const [range, setRange] = useState<Range>('30d')
  const [drawer, setDrawer] = useState<DrawerTab>('totals')
  const [granularity, setGranularity] = useState<Granularity>('day')
  return (
    <div className="flex flex-col gap-[var(--rx-space-md)]">
      <TabRow id="tabs-topbar" caption="topbar" value={range}>
        <Tabs value={range} items={RANGES} variant="topbar" ariaLabel="Time range" onValueChange={setRange} />
      </TabRow>
      <TabRow id="tabs-states" caption="topbar · states">
        <Tabs value="30d" items={RANGES_WITH_DISABLED} variant="topbar" ariaLabel="Time range states" onValueChange={noop} />
      </TabRow>
      <div className="-mt-[var(--rx-space-sm)] grid grid-cols-[132px_1fr]">
        <span />
        <Caption>24h disabled · 7d hover · 30d selected · All focus</Caption>
      </div>
      <TabRow id="tabs-drawer" caption="drawer" value={drawer}>
        <div className="w-[420px]">
          <Tabs value={drawer} items={DRAWER_TABS} variant="drawer" ariaLabel="Project drawer" onValueChange={setDrawer} />
        </div>
      </TabRow>
      <TabRow id="tabs-inline" caption="inline" value={granularity}>
        <Tabs value={granularity} items={GRANULARITY} variant="inline" ariaLabel="Trends granularity" onValueChange={setGranularity} />
      </TabRow>
    </div>
  )
}

function InputGallery() {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(INPUT_CELLS.map((c) => [c.id, c.value])),
  )
  return (
    <div className="grid grid-cols-3 gap-x-[var(--rx-space-lg)] gap-y-[var(--rx-space-md)]">
      {INPUT_CELLS.map((cell) => (
        <label key={cell.id} className="flex flex-col gap-[var(--rx-space-xs)]">
          <Caption>
            {cell.size} · {cell.caption}
          </Caption>
          <Cell id={cell.id}>
            <Input
              value={values[cell.id] ?? ''}
              size={cell.size}
              ariaLabel={`Sample ${cell.size} input, ${cell.caption}`}
              {...(cell.placeholder !== undefined ? { placeholder: cell.placeholder } : {})}
              {...(cell.disabled === true ? { disabled: true } : {})}
              {...(cell.invalid === true ? { invalid: true } : {})}
              onChange={(next) => {
                setValues((v) => ({ ...v, [cell.id]: next }))
              }}
            />
          </Cell>
        </label>
      ))}
    </div>
  )
}

function ModalGallery() {
  const [addOpen, setAddOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [folder, setFolder] = useState('')
  return (
    <div className="flex items-center gap-[var(--rx-space-md)]">
      <Cell id="modal-open-add">
        <Button
          leadingIcon="+"
          onClick={() => {
            setAddOpen(true)
          }}
        >
          Add folder
        </Button>
      </Cell>
      <Cell id="modal-open-remove">
        <Button
          variant="danger"
          onClick={() => {
            setRemoveOpen(true)
          }}
        >
          Remove source
        </Button>
      </Cell>
      <Caption>
        open: <span data-testid="modal-state">{addOpen ? 'add' : removeOpen ? 'remove' : 'none'}</span>
      </Caption>

      <Modal
        open={addOpen}
        title="Add a folder"
        description={`${APP_NAME} reads session logs where they live. Nothing is copied unless you turn on storage.`}
        width="md"
        onOpenChange={setAddOpen}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setAddOpen(false)
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                setAddOpen(false)
              }}
            >
              Add
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-[var(--rx-space-xs)]" data-testid="modal-add-body">
          <Caption>folder path</Caption>
          <Input value={folder} placeholder="~/.claude/projects" ariaLabel="Folder path" autoFocus onChange={setFolder} />
        </div>
      </Modal>

      <Modal
        open={removeOpen}
        title="Remove ci-vm-02?"
        description={`${APP_NAME} stops reading /mnt/ci-vm-02/.claude/projects. The logs stay where they are.`}
        width="sm"
        closeOnBackdrop={false}
        onOpenChange={setRemoveOpen}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setRemoveOpen(false)
              }}
            >
              Cancel
            </Button>
            <Button variant="danger" loading onClick={noop}>
              Removing
            </Button>
          </>
        }
      >
        <div data-testid="modal-remove-body" className="font-sans text-body text-rx-dim">
          702 runs from this folder leave the index.
          <ModalErrorBanner>Could not remove the source: the index is busy. Try again.</ModalErrorBanner>
        </div>
      </Modal>
    </div>
  )
}

export function Gallery() {
  return (
    <div data-testid="gallery" tabIndex={-1} className="outline-none mx-auto flex max-w-[1200px] flex-col px-[var(--rx-space-lg)] pb-[70vh]">
      <Section id="gallery-button" title="Button">
        <KeyboardProbe />
        <ButtonGrid />
      </Section>
      <Section id="gallery-badge-keyhint" title="Badge · KeyHint">
        <BadgeAndKeyHint />
      </Section>
      <Section id="gallery-tabs" title="Tabs">
        <TabsGallery />
      </Section>
      <Section id="gallery-input" title="Input">
        <InputGallery />
      </Section>
      <Section id="gallery-modal" title="Modal">
        <ModalGallery />
      </Section>
      <Section id="gallery-table" title="Table">
        <TableGallery />
      </Section>
      <Section id="gallery-checkbox" title="Checkbox">
        <CheckboxGallery />
      </Section>
      <Section id="gallery-rail" title="Tooltip · LegendRail">
        <RailGallery />
      </Section>
      <Section id="gallery-picker" title="DateRange · ComparePicker">
        <PickerGallery />
      </Section>
    </div>
  )
}
