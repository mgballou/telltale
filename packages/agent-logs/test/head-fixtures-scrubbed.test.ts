import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * The head fixtures are invented in the shapes real logs have. None may carry
 * this machine, its user, a real project or a real id. Every id in them is a
 * placeholder made almost entirely of zeros, so an id copied from a real log
 * fails here whatever it was.
 *
 * File names are checked as well as contents: a Claude Code fixture's folder
 * is a slug, and a slug is a path.
 *
 * `leaksIn` is a function so the last tests can prove it fails on planted
 * leaks. A scrub check that cannot fail proves nothing.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'head')

const PLACEHOLDER_HOME = '/home/dev'
const PLACEHOLDER_USERS: ReadonlySet<string> = new Set(['dev', 'example'])

const PLACEHOLDER_UUID = /^00000000-0000-4000-8000-0000000000[0-9a-f]{2}$/
const PLACEHOLDER_AGENT = /^a0{13}\d{3}$/
const PLACEHOLDER_TOKEN = /_0{10,}\d{0,3}$/

interface Who { readonly username: string; readonly home: string; readonly host: string }
interface Leak { readonly what: string; readonly found: string }

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const asWord = (s: string): RegExp =>
  new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(s)}(?![A-Za-z0-9])`, 'i')

export function leaksIn(text: string, who: Who): readonly Leak[] {
  const leaks: Leak[] = []

  if (who.username.length > 0 && !PLACEHOLDER_USERS.has(who.username)) {
    const hit = asWord(who.username).exec(text)
    if (hit !== null) leaks.push({ what: 'the current user’s name', found: hit[0] })
  }
  if (who.home.length > 1 && who.home !== PLACEHOLDER_HOME && text.includes(who.home)) {
    leaks.push({ what: 'the current user’s home path', found: who.home })
  }
  if (who.host.length > 2) {
    const hit = asWord(who.host).exec(text)
    if (hit !== null) leaks.push({ what: 'this machine’s name', found: hit[0] })
  }
  for (const marker of ['/Users/', '/private/', '-Users-', '-private-']) {
    if (text.includes(marker)) leaks.push({ what: `a ${marker} path`, found: marker })
  }
  if (/larkspur/i.test(text)) leaks.push({ what: 'a private repository name', found: 'larkspur' })
  for (const hit of text.matchAll(/\/home\/(?!dev\/)[^"\s/]*/g)) {
    leaks.push({ what: 'a /home/ path other than /home/dev/', found: hit[0] })
  }
  for (const hit of text.matchAll(/-home-(?!dev-)[A-Za-z0-9]*/g)) {
    leaks.push({ what: 'a slug of a home other than /home/dev', found: hit[0] })
  }
  for (const hit of text.matchAll(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  )) {
    if (!PLACEHOLDER_UUID.test(hit[0]))
      leaks.push({ what: 'a uuid that is not a placeholder', found: hit[0] })
  }
  for (const hit of text.matchAll(/(?<=agent-|"agentId":"|"parentAgentId":")[0-9a-z]+/g)) {
    if (!PLACEHOLDER_AGENT.test(hit[0]))
      leaks.push({ what: 'an agent id that is not a placeholder', found: hit[0] })
  }
  for (const hit of text.matchAll(/\b(?:msg|req|toolu)_[A-Za-z0-9]+/g)) {
    if (!PLACEHOLDER_TOKEN.test(hit[0]))
      leaks.push({ what: 'an API id that is not a placeholder', found: hit[0] })
  }
  for (const hit of text.matchAll(/\b[0-9a-f]{40}\b/g)) {
    if (!/^0+$/.test(hit[0]))
      leaks.push({ what: 'a commit hash that is not all zeros', found: hit[0] })
  }
  return leaks
}

const ME: Who = { username: userInfo().username, home: homedir(), host: hostname() }

const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
  .filter((relative) => statSync(join(ROOT, relative)).isFile())
  .sort()

describe('the head fixtures carry nothing of the machine they were modeled on', () => {
  it('has the fixtures to check', () => {
    expect(files.filter((f) => f.endsWith('.jsonl'))).toHaveLength(8)
    expect(files.filter((f) => f.endsWith('.meta.json'))).toHaveLength(2)
  })

  it.each(files)('%s: its path names nothing real', (relative) => {
    expect(leaksIn(relative, ME)).toEqual([])
  })

  it.each(files)('%s: its contents name nothing real', (relative) => {
    expect(leaksIn(readFileSync(join(ROOT, relative), 'utf8'), ME)).toEqual([])
  })

  it.each(files)('%s: every path in it is under the placeholder home', (relative) => {
    const text = readFileSync(join(ROOT, relative), 'utf8')
    for (const path of text.match(/"\/[^"]*"/g) ?? []) {
      expect(path.startsWith(`"${PLACEHOLDER_HOME}/`)).toBe(true)
    }
  })
})

describe('the check fails when it should', () => {
  const someone: Who = { username: 'someone', home: '/home/someone', host: 'wickmere-7' }

  it('catches planted leaks of every kind', () => {
    const dirty = JSON.stringify({
      a: '/home/someone/projects/app',
      b: '/Users/someone/code',
      c: '/private/tmp/probe',
      d: 'the larkspur repo',
      e: '/home/other/x',
      f: 'owner someone here',
      g: 'ran on wickmere-7',
      h: '-home-other-projects-app',
      i: '3f2a9c10-5b7e-4d21-9a8f-1c2d3e4f5a6b',
      agentId: 'a3f9c2e1b7d4a0c5e',
      j: 'msg_01AbCdEfGhIjKlMnOpQrStUv',
      k: '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b',
    })
    expect(leaksIn(dirty, someone).map((l) => l.what)).toEqual(
      expect.arrayContaining([
        'the current user’s name',
        'the current user’s home path',
        'this machine’s name',
        'a /Users/ path',
        'a /private/ path',
        'a private repository name',
        'a /home/ path other than /home/dev/',
        'a slug of a home other than /home/dev',
        'a uuid that is not a placeholder',
        'an agent id that is not a placeholder',
        'an API id that is not a placeholder',
        'a commit hash that is not all zeros',
      ]),
    )
  })

  it('lets the placeholders through', () => {
    const clean = JSON.stringify({
      cwd: '/home/dev/projects/example-app',
      slug: '-home-dev-projects-example-app',
      id: '00000000-0000-4000-8000-00000000000b',
      agentId: 'a0000000000000001',
      message: 'msg_000000000000000000000001',
      commit: '0000000000000000000000000000000000000000',
    })
    expect(leaksIn(clean, someone)).toEqual([])
  })
})
