import { readdirSync, readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'transcript')

/** What a fixture may not carry: this machine, this user, and the real project's name. */
const FORBIDDEN: readonly (readonly [string, string])[] = [
  ['the current user name', userInfo().username],
  ['the home directory', homedir()],
  ['/private/', '/private/'],
  ['/Users/', '/Users/'],
  ['larkspur', 'larkspur'],
]

const files = readdirSync(DIR).filter((name) => name.endsWith('.jsonl'))

describe('the transcript fixtures hold nothing from the machine they came from', () => {
  it('has fixtures to check', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  it('has no forbidden string that could match everything', () => {
    for (const [, needle] of FORBIDDEN) expect(needle.length).toBeGreaterThan(2)
  })

  describe.each(files)('%s', (name) => {
    const text = readFileSync(join(DIR, name), 'utf8')

    it.each(FORBIDDEN)('does not contain %s', (_label, needle) => {
      expect(text.toLowerCase()).not.toContain(needle.toLowerCase())
    })

    it('is one JSON object per line', () => {
      for (const line of text.split('\n').filter((l) => l.length > 0)) {
        expect(typeof JSON.parse(line)).toBe('object')
      }
    })
  })
})
