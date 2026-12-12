/** Never-copy patterns: what they match, and which are refused. */

import { describe, expect, it } from 'vitest'

import { checkExcludePatterns, neverCopyMatcher } from '../../src/storage/patterns.js'

describe('neverCopyMatcher', () => {
  const matches = (pattern: string, text: string): boolean => neverCopyMatcher([pattern])(text)

  it('matches a plain pattern as a substring', () => {
    expect(matches('acme-client', '/home/dev/projects/acme-client/web')).toBe(true)
    expect(matches('acme-client', '/home/dev/projects/example-app')).toBe(false)
  })

  it('ignores case, so a folder typed another way is still never copied', () => {
    expect(matches('Acme-Client', '/home/dev/projects/acme-client')).toBe(true)
    expect(matches('acme', 'C:\\Work\\ACME\\site')).toBe(true)
  })

  it('treats either separator alike', () => {
    expect(matches('work/acme', 'C:\\Work\\Acme\\site')).toBe(true)
    expect(matches('work\\acme', '/srv/work/acme')).toBe(true)
  })

  it('reads * as any run of characters and ? as one, anywhere in the text', () => {
    expect(matches('projects/*-client', '/home/dev/projects/acme-client/web')).toBe(true)
    expect(matches('client-?/', '/srv/client-7/logs')).toBe(true)
    expect(matches('client-?/', '/srv/client-42/logs')).toBe(false)
  })

  it('takes every other character as itself', () => {
    expect(matches('a.b (x)', '/srv/a.b (x)/y')).toBe(true)
    expect(matches('a.b', '/srv/aXb')).toBe(false)
  })

  it('matches nothing when there are no patterns', () => {
    expect(neverCopyMatcher([])('/anything')).toBe(false)
  })

  it('trims a pattern, so a stray space cannot let a folder through', () => {
    expect(matches(' acme ', '/srv/acme/site')).toBe(true)
  })

  it('matches nothing with a blank pattern, so a delete cannot take everything', () => {
    expect(matches('  ', '/srv/acme/site')).toBe(false)
    expect(matches('', '')).toBe(false)
  })
})

describe('checkExcludePatterns', () => {
  it('trims each pattern and drops repeats', () => {
    expect(checkExcludePatterns([' acme ', 'acme', 'other'])).toEqual({ ok: true, patterns: ['acme', 'other'] })
  })

  it('refuses a blank pattern, which would match every file', () => {
    expect(checkExcludePatterns(['acme', '  '])).toEqual({ ok: false, index: 1 })
  })
})
