// @vitest-environment jsdom
// Where the keyboard is after a screen changes, or after the thing it was on is taken away.

import { act, cleanup, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { useScreenFocus } from '../src/shell/use-screen-focus'

afterEach(cleanup)

function Shell({ at, children }: { readonly at: string; readonly children: ReactNode }) {
  const main = useRef<HTMLElement>(null)
  useScreenFocus(main, at, at === 'index')
  return (
    <>
      <button type="button">Search</button>
      <main ref={main} tabIndex={-1}>
        <div key={at}>{children}</div>
      </main>
    </>
  )
}

const canvas = <button type="button" data-focus-home="" data-focus-key="galaxy">galaxy</button>
const runs = <button type="button" data-focus-key="runs">runs</button>
const index = <Shell at="index">{canvas}</Shell>
const project = <Shell at="project">{canvas}{runs}</Shell>
const record = <Shell at="record"><button type="button">Share</button></Shell>

const focus = (name: string): void => {
  act(() => {
    screen.getByRole('button', { name }).focus()
  })
}
const focused = (): string => document.activeElement?.textContent ?? ''
/** Lets the page's MutationObserver run. */
const observed = (): Promise<void> => act(() => new Promise<void>((done) => { setTimeout(done) }))

describe('focus across screens', () => {
  it('goes to the galaxy of a new screen, or to the screen itself, and back to what it was on', () => {
    const { rerender } = render(index)
    focus('galaxy')
    rerender(project)
    expect(focused()).toBe('galaxy')
    focus('runs')
    rerender(record)
    expect(document.activeElement).toBe(screen.getByRole('main'))
    rerender(project)
    expect(focused()).toBe('runs')
    rerender(index)
    expect(focused()).toBe('galaxy')
    // A project opened again from the Index starts afresh.
    rerender(project)
    expect(focused()).toBe('galaxy')
  })

  it('waits on the screen for a list that is still loading', async () => {
    const { rerender } = render(project)
    focus('runs')
    rerender(record)
    rerender(<Shell at="project">{canvas}</Shell>)
    expect(document.activeElement).toBe(screen.getByRole('main'))
    rerender(project)
    await observed()
    expect(focused()).toBe('runs')
  })

  it('leaves focus the person put in the top bar', () => {
    const { rerender } = render(index)
    focus('Search')
    rerender(project)
    expect(focused()).toBe('Search')
  })

  it('goes to the nearest control left when the focused one is taken away', async () => {
    const chips = (names: readonly string[]) => (
      <Shell at="index">
        {canvas}
        <div>{names.map((name) => <button key={name} type="button">{name}</button>)}</div>
      </Shell>
    )
    const { rerender } = render(chips(['one', 'two']))
    focus('two')
    rerender(chips(['one']))
    await observed()
    expect(focused()).toBe('one')
  })
})
