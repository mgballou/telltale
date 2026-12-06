import { readFileSync, readdirSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { leaksIn } from '../leaks.js'

/**
 * No `agy` fixture may carry a real user, home path, machine or email. The
 * fixtures were written by hand from the shape of real transcripts, and this
 * proves nothing slipped in. On top of the shared checks (`leaksIn`), it looks
 * for host names: this machine's own, a Windows default name, a private-network
 * suffix, and any web host other than the reserved example ones.
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const AGY_FIXTURES = join(HERE, '..', '..', 'fixtures', 'agy')

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Host names reserved for examples (RFC 2606), which a fixture may name. */
const EXAMPLE_HOST = /^(?:[\w-]+\.)*(?:example\.(?:com|org|net)|localhost)$/i

interface Leak { readonly what: string; readonly found: string }

function hostsIn(text: string, machine: string): readonly Leak[] {
  const leaks: Leak[] = []

  if (machine.length > 0 && machine !== 'localhost') {
    const asWord = new RegExp(`(?<![\\w-])${escapeRegExp(machine)}(?![\\w-])`, 'i')
    const hit = asWord.exec(text)
    if (hit !== null) leaks.push({ what: 'this machine’s host name', found: hit[0] })
  }

  for (const hit of text.matchAll(/\b(?:DESKTOP|LAPTOP|WIN)-[A-Z0-9]{6,}\b/gi)) {
    leaks.push({ what: 'a Windows machine name', found: hit[0] })
  }

  for (const hit of text.matchAll(/\b[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|corp|home\.arpa)\b/gi)) {
    leaks.push({ what: 'a private-network host name', found: hit[0] })
  }

  for (const hit of text.matchAll(/\b(?:https?|ssh|git):\/\/(?:[^@/\s"]+@)?([^/:\s"]+)/gi)) {
    const host = hit[1] ?? ''
    if (!EXAMPLE_HOST.test(host)) leaks.push({ what: 'a web host', found: host })
  }

  return leaks
}

const walk = (dir: string): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return walk(full)
    return entry.isFile() ? [full] : []
  })

const ME = { username: userInfo().username, home: homedir() }
const MACHINE = hostname()
const files = walk(AGY_FIXTURES)
  .map((f) => relative(AGY_FIXTURES, f))
  .sort()

describe('the agy fixtures carry nothing of a real machine or session', () => {
  it('has fixture files to check', () => {
    expect(files).toEqual([
      'brain/00000000-0000-4000-8000-0000000000a1/.system_generated/logs/transcript_full.jsonl',
      'brain/00000000-0000-4000-8000-0000000000a2/.system_generated/logs/transcript_full.jsonl',
      'odd-lines.jsonl',
    ])
  })

  describe.each(files)('%s', (name) => {
    const text = readFileSync(join(AGY_FIXTURES, name), 'utf8')

    it('names no user, home path, real path, real id or email', () => {
      expect(leaksIn(text, ME)).toEqual([])
      expect(leaksIn(name, ME)).toEqual([])
    })

    it('names no real-looking host', () => {
      expect(hostsIn(text, MACHINE)).toEqual([])
    })

    it('keeps to the placeholder project', () => {
      const paths = text.match(/\/home\/[^"\s]*/g) ?? []
      expect(paths.every((p) => p.startsWith('/home/dev/projects/example-app'))).toBe(true)
    })
  })

  it('the parser test holds no leak', () => {
    const text = readFileSync(join(HERE, 'agy.test.ts'), 'utf8')
    expect(leaksIn(text, ME)).toEqual([])
    expect(hostsIn(text, MACHINE)).toEqual([])
  })

  /** The checks above only count if they can fail. */
  it('would catch a leak: it fails on a planted home path, host name and email', () => {
    const dirty = JSON.stringify({
      step_index: 0,
      type: 'GENERIC',
      content: [
        'cd /home/someone/projects/app',
        'ssh build@devbox.corp',
        'host DESKTOP-AB12CD3',
        'fetched https://git.acme-internal.io/repo',
        'mail someone@mail.test',
        'machine probe-box-7',
      ].join('\n'),
    })
    const shared = leaksIn(dirty, { username: 'someone', home: '/home/someone' }).map((l) => l.what)
    expect(shared).toEqual(
      expect.arrayContaining([
        'the current user’s home path',
        'a /home/ path other than /home/dev/',
        'an email address',
      ]),
    )
    const hosts = hostsIn(dirty, 'probe-box-7')
    expect(hosts.map((l) => l.what)).toEqual(
      expect.arrayContaining([
        'this machine’s host name',
        'a Windows machine name',
        'a private-network host name',
        'a web host',
      ]),
    )
    expect(hosts.map((l) => l.found)).toEqual(
      expect.arrayContaining(['probe-box-7', 'DESKTOP-AB12CD3', 'devbox.corp', 'git.acme-internal.io']),
    )
  })

  it('lets the placeholders through', () => {
    const clean = JSON.stringify({
      uri: 'file:///home/dev/projects/example-app/out/icon.png',
      url: 'https://docs.example.com/release-notes',
      local: 'http://localhost:8000/',
      file: 'src/date.ts and package.json',
      who: 'dev@example.com',
    })
    expect(leaksIn(clean, { username: 'someone', home: '/home/someone' })).toEqual([])
    expect(hostsIn(clean, 'probe-box-7')).toEqual([])
  })
})
