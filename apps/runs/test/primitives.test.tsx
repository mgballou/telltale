// @vitest-environment jsdom
// The six primitives. The real check is
// `node scripts/app-check.mjs gallery` against the built Windows app; these cover the parts in jsdom.

import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { cleanup, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Badge } from '../src/components/primitives/badge'
import { Button } from '../src/components/primitives/button'
import { Input } from '../src/components/primitives/input'
import { KeyHint } from '../src/components/primitives/key-hint'
import { Modal } from '../src/components/primitives/modal'
import { Tabs, type TabItem } from '../src/components/primitives/tabs'
import { Gallery } from '../src/routes/gallery'
import { expectedTabOrder } from '../src/routes/gallery-ids'
import { TypeSheet } from '../src/routes/type-sheet'

const APP = resolve(import.meta.dirname, '..')
const PRIMITIVES = resolve(APP, 'src/components/primitives')

afterEach(() => {
  cleanup()
})

describe('restyled with tokens only', () => {
  it('no primitive hard-codes a color', () => {
    for (const file of readdirSync(PRIMITIVES).filter((f) => f.endsWith('.tsx'))) {
      const code = readFileSync(resolve(PRIMITIVES, file), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n')
      expect(code, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/)
      expect(code, file).not.toMatch(/\b(?:bg|text|border|outline)-(?:white|black|neutral|gray|zinc|slate|red|green)-?/)
    }
  })

  it('no primitive casts a shadow', () => {
    for (const file of readdirSync(PRIMITIVES).filter((f) => f.endsWith('.tsx'))) {
      const code = readFileSync(resolve(PRIMITIVES, file), 'utf8')
      expect(code, file).not.toMatch(/\bshadow-|\bring-|backdrop-blur/)
    }
  })
})

// ---------------------------------------------------------------------------------------------
// Button

describe('Button', () => {
  it('is a native button that Enter and Space press', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<Button onClick={onClick}>Rescan all</Button>)
    const button = screen.getByRole('button', { name: 'Rescan all' })
    expect(button.getAttribute('type')).toBe('button')
    await user.tab()
    expect(document.activeElement).toBe(button)
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onClick).toHaveBeenCalledTimes(2)
  })

  it('writes the trailing count as "Sources (4)"', () => {
    render(
      <Button trailingCount={4} active onClick={vi.fn()}>
        Sources
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Sources (4)' })
    expect(button.dataset['active']).toBe('true')
  })

  it('swaps the leading icon for a spinner and stops interaction while loading', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const { rerender } = render(
      <Button leadingIcon="+" onClick={onClick}>
        Add folder
      </Button>,
    )
    expect(screen.getByRole('button').textContent).toBe('+Add folder')
    rerender(
      <Button leadingIcon="+" loading onClick={onClick}>
        Add folder
      </Button>,
    )
    const button = screen.getByRole('button')
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(button.textContent).toBe('Add folder')
    expect(button.querySelector('[data-slot="button-spinner"]')).not.toBeNull()
    await user.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('keeps focus on a button that starts to load', () => {
    const { rerender } = render(<Button onClick={vi.fn()}>Rescan all</Button>)
    const button = screen.getByRole('button')
    button.focus()
    rerender(<Button loading onClick={vi.fn()}>Rescan all</Button>)
    expect(document.activeElement).toBe(button)
    expect(button.getAttribute('aria-disabled')).toBe('true')
  })

  it('shows only the spinner on a loading icon button', () => {
    render(
      <Button variant="icon" ariaLabel="Pause" loading onClick={vi.fn()}>
        ||
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Pause' })
    expect(button.textContent).toBe('')
    expect(button.querySelector('[data-slot="button-spinner"]')).not.toBeNull()
  })

  it('dims and ignores presses when disabled', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <Button disabled onClick={onClick}>
        Reset
      </Button>,
    )
    const button = screen.getByRole('button')
    expect(button.className).toContain('data-[disabled=true]:opacity-45')
    expect(button.dataset['disabled']).toBe('true')
    await user.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('sizes md 28px, sm 22px and icon square', () => {
    render(
      <>
        <Button onClick={vi.fn()}>md</Button>
        <Button size="sm" onClick={vi.fn()}>
          sm
        </Button>
        <Button variant="icon" ariaLabel="Pause" onClick={vi.fn()}>
          ||
        </Button>
      </>,
    )
    expect(screen.getByRole('button', { name: 'md' }).className).toMatch(/\bh-7\b.*\brounded-md\b/)
    expect(screen.getByRole('button', { name: 'sm' }).className).toMatch(/\bh-\[22px\].*\brounded-sm\b/)
    expect(screen.getByRole('button', { name: 'Pause' }).className).toMatch(/\bw-7\b/)
  })
})

// ---------------------------------------------------------------------------------------------
// Badge

describe('Badge', () => {
  it('maps each tone to its token color', () => {
    const tones = { neutral: 'text-rx-dim', ok: 'text-rx-fg', warning: 'text-warn', error: 'text-bad', good: 'text-good' } as const
    for (const [tone, cls] of Object.entries(tones)) {
      render(<Badge label={tone} tone={tone as keyof typeof tones} />)
      const badge = screen.getByText(tone)
      expect(badge.tagName).toBe('SPAN')
      expect(badge.className).toContain(cls)
      expect(badge.className).toContain('tabular-nums')
    }
  })

  it('shows the detail on hover', () => {
    render(<Badge label="7 malformed lines" tone="warning" detailTooltip="7 lines could not be parsed" />)
    expect(screen.getByText('7 malformed lines').getAttribute('title')).toBe('7 lines could not be parsed')
  })
})

// ---------------------------------------------------------------------------------------------
// KeyHint

describe('KeyHint', () => {
  it('renders a plain hint as a key cap', () => {
    render(<KeyHint keys="⌘K" />)
    expect(screen.getByText('⌘K').tagName).toBe('KBD')
  })

  it('renders the clickable Esc as a named button', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<KeyHint keys="Esc" label="Zoom out to all projects (Escape)" clickable onClick={onClick} />)
    const button = screen.getByRole('button', { name: 'Zoom out to all projects (Escape)' })
    expect(button.textContent).toBe('Esc')
    await user.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('hides HUD chips from assistive tech and bolds the snap target', () => {
    render(
      <>
        <KeyHint keys="" label="scroll to zoom · F snap · ⌘K search" variant="hud" />
        <KeyHint keys="F" label="billing-api · F to snap" variant="snapBadge" />
      </>,
    )
    const hud = screen.getByText('scroll to zoom · F snap · ⌘K search')
    expect(hud.getAttribute('aria-hidden')).toBe('true')
    const name = screen.getByText('billing-api')
    expect(name.className).toContain('font-semibold')
    expect(name.parentElement?.textContent).toBe('billing-api · F to snap')
  })
})

// ---------------------------------------------------------------------------------------------
// Tabs

type Range = '24h' | '7d' | '30d' | 'All'

function RangeTabs({ items, onChange }: { items: readonly TabItem<Range>[]; onChange: (r: Range) => void }) {
  const [value, setValue] = useState<Range>('30d')
  return (
    <Tabs
      value={value}
      items={items}
      ariaLabel="Time range"
      onValueChange={(next) => {
        setValue(next)
        onChange(next)
      }}
    />
  )
}

const RANGES: readonly TabItem<Range>[] = [
  { value: '24h', label: '24h', disabled: true },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: 'All', label: 'All' },
]

describe('Tabs', () => {
  it('is a labelled tablist with the selected tab marked', () => {
    render(<RangeTabs items={RANGES} onChange={vi.fn()} />)
    expect(screen.getByRole('tablist', { name: 'Time range' })).toBeDefined()
    expect(screen.getByRole('tab', { name: '30d' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tab', { name: '7d' }).getAttribute('aria-selected')).toBe('false')
  })

  it('moves with the arrow keys, Home and End, and skips a disabled tab', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<RangeTabs items={RANGES} onChange={onChange} />)
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '30d' }))
    await user.keyboard('{ArrowRight}')
    expect(onChange).toHaveBeenLastCalledWith('All')
    await user.keyboard('{Home}')
    expect(onChange).toHaveBeenLastCalledWith('7d')
    await user.keyboard('{ArrowLeft}')
    expect(onChange).toHaveBeenLastCalledWith('All')
    await user.keyboard('{End}')
    expect(screen.getByRole('tab', { name: 'All' }).getAttribute('aria-selected')).toBe('true')
    expect(onChange).not.toHaveBeenCalledWith('24h')
  })

  it('puts a | between inline tabs and a hairline under drawer tabs', () => {
    render(
      <>
        <Tabs value="day" items={[{ value: 'day', label: 'per day' }, { value: 'week', label: 'per week' }]} variant="inline" ariaLabel="Granularity" onValueChange={vi.fn()} />
        <Tabs value="t" items={[{ value: 't', label: 'Totals & runs' }, { value: 'r', label: 'Trends' }]} variant="drawer" ariaLabel="Drawer" onValueChange={vi.fn()} />
      </>,
    )
    expect(screen.getByRole('tablist', { name: 'Granularity' }).textContent).toBe('per day|per week')
    expect(screen.getByRole('tablist', { name: 'Drawer' }).className).toContain('border-b')
  })
})

// ---------------------------------------------------------------------------------------------
// Input

describe('Input', () => {
  it('hands back the new string', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Input value="" ariaLabel="Label" onChange={onChange} />)
    await user.type(screen.getByRole('textbox', { name: 'Label' }), 'a')
    expect(onChange).toHaveBeenCalledWith('a')
  })

  it('marks an invalid value and passes Enter and Escape to the caller', async () => {
    const user = userEvent.setup()
    const keys: string[] = []
    render(
      <Input
        value="dana-mbp"
        size="sm"
        invalid
        ariaLabel="Source label"
        onChange={vi.fn()}
        onKeyDown={(e) => {
          keys.push(e.key)
        }}
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Source label' })
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.className).toMatch(/\bh-6\b.*\brounded-sm\b/)
    input.focus()
    await user.keyboard('{Enter}{Escape}')
    expect(keys).toEqual(['Enter', 'Escape'])
  })

  it('cannot be edited when disabled', () => {
    render(<Input value="x" disabled ariaLabel="Off" onChange={vi.fn()} />)
    expect(screen.getByRole('textbox', { name: 'Off' }).hasAttribute('disabled')).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// Modal

function ModalHarness({ closeOnBackdrop = true }: { closeOnBackdrop?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true)
        }}
      >
        Add folder
      </Button>
      <Modal open={open} title="Add a folder" description="Pick a folder." closeOnBackdrop={closeOnBackdrop} onOpenChange={setOpen}>
        <Input value="" ariaLabel="Folder path" autoFocus onChange={vi.fn()} />
      </Modal>
    </>
  )
}

describe('Modal', () => {
  it('opens as a labelled modal dialog, and Esc closes it and returns focus to the opener', async () => {
    const user = userEvent.setup()
    render(<ModalHarness />)
    const opener = screen.getByRole('button', { name: 'Add folder' })
    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Add a folder' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Folder path' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('ignores a backdrop press when closeOnBackdrop is false', async () => {
    const user = userEvent.setup()
    render(<ModalHarness closeOnBackdrop={false} />)
    await user.click(screen.getByRole('button', { name: 'Add folder' }))
    const backdrop = document.querySelector('[data-slot="modal-backdrop"]')
    if (!(backdrop instanceof HTMLElement)) throw new Error('no backdrop')
    await user.pointer({ keys: '[MouseLeft]', target: backdrop })
    expect(screen.getByRole('dialog')).toBeDefined()
  })

  it('sets the fixed widths', () => {
    render(
      <Modal open title="t" width="lg" onOpenChange={vi.fn()}>
        body
      </Modal>,
    )
    expect(screen.getByRole('dialog').className).toContain('w-[640px]')
  })
})

// ---------------------------------------------------------------------------------------------
// The gallery's Tab order, as jsdom sees it (the app check repeats this in WebView2).

describe('gallery', () => {
  it('Tab reaches every control in the planned order', async () => {
    const user = userEvent.setup()
    render(<Gallery />)
    const expected = expectedTabOrder()
    const seen: string[] = []
    while (seen.length < expected.length) {
      await user.tab()
      const id = document.activeElement?.closest('[data-gallery-id]')?.getAttribute('data-gallery-id')
      seen.push(id ?? `(${document.activeElement?.tagName ?? 'none'})`)
    }
    expect(seen).toEqual(expected)
    // It tabs through the whole gallery, about 1.9 s alone and over 5 s when the machine is busy.
  }, 20_000)
})

describe('sample text', () => {
  it('calls the app Telltale in both gallery dialogs and on the type sheet', async () => {
    const user = userEvent.setup()
    const gallery = render(<Gallery />)
    const cell = (id: string) => within(gallery.container.querySelector<HTMLElement>(`[data-gallery-id="${id}"]`) ?? document.body)
    await user.click(cell('modal-open-add').getByRole('button'))
    expect(screen.getByRole('dialog').textContent).toContain('Telltale reads session logs where they live.')
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    await user.click(cell('modal-open-remove').getByRole('button'))
    expect(screen.getByRole('dialog').textContent).toContain('Telltale stops reading ')
    gallery.unmount()

    render(<TypeSheet />)
    expect(screen.getByTestId('ts-sample-text-brand-sans').textContent).toBe('Telltale')
    expect(screen.getByTestId('ts-sample-text-body-sans').textContent).toBe('Telltale reads session logs where they live.')
  }, 20_000)
})
