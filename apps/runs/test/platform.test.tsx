// @vitest-environment jsdom
// The words that follow the system: key names, and a failed call in plain words.

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { failureText } from '../src/lib/error-text'
import { searchKeys } from '../src/lib/platform'
import { indexHint } from '../src/routes/index-screen'
import { TopBar } from '../src/shell/top-bar'

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0.0.0'
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the search key', () => {
  it('is ⌘K on a Mac and Ctrl+K elsewhere', () => {
    expect(searchKeys(MAC)).toBe('⌘K')
    expect(searchKeys(WINDOWS)).toBe('Ctrl+K')
    expect(searchKeys(LINUX)).toBe('Ctrl+K')
  })

  it.each([[MAC, '⌘K'], [WINDOWS, 'Ctrl+K']])('reads the same in the top bar and the Index hint', (userAgent, keys) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
    const nothing = (): void => undefined
    render(
      <TopBar appName="Telltale" breadcrumbs={[{ label: 'All projects' }]} showEscProjectButton={false} range="30d" rangeTabsActive sourceLabelCount={1} sourceDot={null} sourcesActive={false} windowInset={0} onOpenSearch={nothing} onRangeChange={nothing} onOpenSources={nothing} />,
    )
    const trigger = screen.getByTestId('topbar-search')
    expect(trigger.textContent).toContain(keys)
    expect(trigger.title).toBe(`Search runs, files and tools (${keys})`)
    expect(indexHint()).toBe(`scroll to zoom · F snap · ${keys} search`)
  })
})

describe('a failed call', () => {
  it('says what happened, what to do next, and the kind for a bug report', () => {
    expect(failureText('Your runs did not load.', 'Pick another range to try again.', { kind: 'internal', why: 'a stack trace' })).toBe('Your runs did not load. Pick another range to try again. (Error: internal)')
  })

  it('names the next step its kind calls for', () => {
    expect(failureText('Your runs did not load.', 'Pick another range.', { kind: 'copy-running' })).toBe('Your runs did not load. App storage is being updated. Try again when it ends. (Error: copy-running)')
  })
})
