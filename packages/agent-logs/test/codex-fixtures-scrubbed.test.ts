import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { CODEX_FIXTURES, everyBuiltLine } from './codex-lines.js'
import { leaksIn, reposIn } from './leaks.js'

/**
 * No Codex fixture may carry a real name, machine, repository, path or
 * session. That covers the files in `fixtures/codex/`, every line the
 * builders in `codex-lines.ts` make, and the test files that hold lines of
 * their own. The source these were ported from named real task and pool
 * names in its comments; those names are checked for too.
 *
 * `leaksIn` is a function so one test can prove it fails on planted leaks.
 */
const HERE = dirname(fileURLToPath(import.meta.url))

const ME = { username: userInfo().username, home: homedir() }

const fixtureFiles = (): readonly string[] =>
  readdirSync(CODEX_FIXTURES)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()

/** Test files that hold rollout lines of their own. */
const LINE_HOLDERS: readonly string[] = [
  'codex-lines.ts',
  'codex-sessions.test.ts',
  'codex-budget.test.ts',
  'node/codex-sessions.test.ts',
]

describe('the Codex fixtures carry nothing of a real machine or session', () => {
  it('has fixture files to check', () => {
    expect(fixtureFiles()).toEqual([
      'fork-and-calls.jsonl',
      'hit-and-recovery.jsonl',
      'millisecond-reset-hit.jsonl',
      'orphan-hit.jsonl',
      'reading-before-orphan.jsonl',
      'rollout-mixed.jsonl',
      'subagent-guardian.jsonl',
    ])
  })

  describe.each(fixtureFiles())('%s', (name) => {
    const text = readFileSync(join(CODEX_FIXTURES, name), 'utf8')

    it('names no user, home, real path, real name, real id or email', () => {
      expect(leaksIn(text, ME)).toEqual([])
      expect(reposIn(text)).toEqual([])
    })

    it('keeps to the placeholder repository', () => {
      const paths = text.match(/\/home\/[^"\s]*/g) ?? []
      expect(paths.every((p) => p.startsWith('/home/dev/projects/example-app'))).toBe(true)
    })

    it('is one JSON object per line', () => {
      for (const line of text.split('\n').filter((l) => l.length > 0)) {
        const parsed: unknown = JSON.parse(line)
        expect(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)).toBe(true)
      }
    })
  })

  it('builds no line that leaks', () => {
    for (const line of everyBuiltLine()) {
      expect(leaksIn(line, ME)).toEqual([])
      expect(reposIn(line)).toEqual([])
    }
  })

  it.each(LINE_HOLDERS)('%s holds no leak', (name) => {
    expect(leaksIn(readFileSync(join(HERE, name), 'utf8'), ME)).toEqual([])
  })

  /** The checks above only count if they can fail. */
  it('would catch a leak: the check fails on planted ones', () => {
    const who = { username: 'someone', home: '/home/someone' }
    const dirty = JSON.stringify({
      a: '/home/someone/projects/app',
      b: '/Users/someone/code',
      c: '/private/tmp/probe',
      d: 'the larkspur repo',
      e: '/home/other/x',
      f: 'owner someone here',
      g: 'pool pool-alder',
      h: '01a1fbf9-1234-4abc-8def-0123456789ab',
      i: 'someone@mail.test',
    })
    const found = leaksIn(dirty, who).map((l) => l.what)
    expect(found).toEqual(
      expect.arrayContaining([
        'the current user’s name',
        'the current user’s home path',
        'a /Users/ path',
        'a /private/ path',
        'a /home/ path other than /home/dev/',
        'a real name',
        'a real-looking id',
        'an email address',
      ]),
    )
  })

  it('reads "runner" as a word on a hosted CI machine, and still catches its home path', () => {
    // GitHub's hosted machines run as `runner`, a word this code uses for Claude, Codex and Antigravity.
    const ci = { username: 'runner', home: '/home/runner' }
    expect(leaksIn(JSON.stringify({ runner: 'codex', note: 'the runner wrote it' }), ci)).toEqual([])
    expect(leaksIn('/home/runner/work/app', ci).map((l) => l.what)).toEqual(
      expect.arrayContaining(['the current user’s home path', 'a /home/ path other than /home/dev/']),
    )
  })

  it('lets the placeholders through', () => {
    const clean = JSON.stringify({
      cwd: '/home/dev/projects/example-app',
      id: '00000000-0000-4000-8000-0000000000c1',
      who: 'dev@example.com',
    })
    expect(leaksIn(clean, { username: 'someone', home: '/home/someone' })).toEqual([])
    expect(reposIn(clean)).toEqual([])
    expect(reposIn('copied from orrery')).toEqual(['orrery'])
  })
})
