import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { leaksIn } from '../leaks.js'

const EVENTS_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'events')
const ME = { username: userInfo().username, home: homedir() }
const files = readdirSync(EVENTS_FIXTURES).filter((name) => name.endsWith('.jsonl')).sort()

describe('the event fixtures carry nothing of a real machine or session', () => {
  it('has fixture files to check', () => {
    expect(files).toEqual(['claude-events.jsonl', 'codex-events.jsonl'])
  })

  it.each(files)('%s has no user, home, real path, real name, real id or email', (name) => {
    const text = readFileSync(join(EVENTS_FIXTURES, name), 'utf8')
    expect(leaksIn(text, ME)).toEqual([])
  })
})
