import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * No fixture may carry a real name, machine,
 * repository or path. The seven files use `/home/dev/projects/example-app` and
 * nothing else. Session ids and prompt ids are random and may stay.
 *
 * `leaksIn` is a function so one test can prove it fails on a planted leak. A
 * scrub check that cannot fail proves nothing.
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/statusline')

/** The placeholder user in the fixtures. It is not a leak if the runner has that name. */
const PLACEHOLDER_HOME = '/home/dev'
const PLACEHOLDER_USERS: ReadonlySet<string> = new Set(['dev', 'example'])

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface Leak { readonly what: string; readonly found: string }

export function leaksIn(
  text: string,
  who: { readonly username: string; readonly home: string },
): readonly Leak[] {
  const leaks: Leak[] = []

  if (who.username.length > 0 && !PLACEHOLDER_USERS.has(who.username)) {
    const asWord = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(who.username)}(?![A-Za-z0-9])`, 'i')
    const hit = asWord.exec(text)
    if (hit !== null) leaks.push({ what: 'the current user’s name', found: hit[0] })
  }

  if (who.home.length > 1 && who.home !== PLACEHOLDER_HOME && text.includes(who.home)) {
    leaks.push({ what: 'the current user’s home path', found: who.home })
  }

  for (const marker of ['/Users/', '/private/']) {
    if (text.includes(marker)) leaks.push({ what: `a ${marker} path`, found: marker })
  }

  if (/larkspur/i.test(text)) leaks.push({ what: 'a private repository name', found: 'larkspur' })

  for (const hit of text.matchAll(/\/home\/(?!dev\/)[^"\s/]*/g)) {
    leaks.push({ what: 'a /home/ path other than /home/dev/', found: hit[0] })
  }

  return leaks
}

const ME = { username: userInfo().username, home: homedir() }

const fixtureFiles = (): readonly string[] =>
  readdirSync(FIXTURES)
    .filter((name) => name.endsWith('.json'))
    .sort()

describe('the status-line fixtures carry nothing of the machine they were lifted from', () => {
  it('has all seven files', () => {
    expect(fixtureFiles()).toEqual([
      'wDT-p1.json',
      'wDV-p1.json',
      'wDZ-p1.json',
      'wE5-p1.json',
      'wE8-p1.json',
      'wE9-p1.json',
      'wEA-p1.json',
    ])
  })

  it.each(fixtureFiles())(
    '%s names no user, home path, /Users/, /private/, larkspur or other /home/',
    (name) => {
      const text = readFileSync(join(FIXTURES, name), 'utf8')
      expect(leaksIn(text, ME)).toEqual([])
    },
  )

  it.each(fixtureFiles())('%s keeps to the placeholder repository', (name) => {
    const text = readFileSync(join(FIXTURES, name), 'utf8')
    const paths = text.match(/\/home\/[^"\s]*/g) ?? []
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.every((p) => p.startsWith('/home/dev/'))).toBe(true)
  })

  /** The check above only counts if it can fail. */
  it('would catch a leak: the check fails on planted ones', () => {
    const who = { username: 'someone', home: '/home/someone' }
    const dirty = JSON.stringify({
      a: '/home/someone/projects/app',
      b: '/Users/someone/code',
      c: '/private/tmp/probe',
      d: 'the larkspur repo',
      e: '/home/other/x',
      f: 'owner someone here',
    })
    const found = leaksIn(dirty, who).map((l) => l.what)
    expect(found).toEqual(
      expect.arrayContaining([
        'the current user’s name',
        'the current user’s home path',
        'a /Users/ path',
        'a /private/ path',
        'a private repository name',
        'a /home/ path other than /home/dev/',
      ]),
    )
  })

  it('lets the placeholder path through', () => {
    const clean = '{"cwd":"/home/dev/projects/example-app"}'
    expect(leaksIn(clean, { username: 'someone', home: '/home/someone' })).toEqual([])
  })
})
