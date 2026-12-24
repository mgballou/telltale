import { describe, expect, it } from 'vitest'

import { assertExpectedSearchMatch, assertTimedSearchReplies, SEARCH_QUERIES } from '../../app-check-m2/search-api.ts'
import type { Mark } from '../../app-check-m1/scan.ts'

const mark = (detail: Record<string, unknown>): Mark => ({ name: 'test', detail } as Mark)

describe('search API positive and negative match assertions', () => {
  it('requires the intended fictional title hit', () => {
    expect(() => assertExpectedSearchMatch({ titleHit: false }, 'title')).toThrow(/title/)
    expect(() => assertExpectedSearchMatch({ titleHit: true }, 'title')).not.toThrow()
  })

  it('requires the intended fictional file hit', () => {
    expect(() => assertExpectedSearchMatch({ fileHit: false }, 'file')).toThrow(/file/)
    expect(() => assertExpectedSearchMatch({ fileHit: true }, 'file')).not.toThrow()
  })

  it('requires the explicit no-match control to stay empty', () => {
    expect(() => assertExpectedSearchMatch({ matched: 0 }, 'none')).not.toThrow()
    expect(() => assertExpectedSearchMatch({ matched: 1 }, 'none')).toThrow(/explicit finite zero/)
    expect(() => assertExpectedSearchMatch({}, 'none')).toThrow(/explicit finite zero/)
    expect(() => assertExpectedSearchMatch({ matched: '0' }, 'none')).toThrow(/explicit finite zero/)
  })

  it('uses ten distinct queries with positive title and file controls', () => {
    expect(new Set(SEARCH_QUERIES.map((item) => item.query)).size).toBe(10)
    expect(SEARCH_QUERIES.filter((item) => item.expect === 'title')).toHaveLength(2)
    expect(SEARCH_QUERIES.filter((item) => item.expect === 'file')).toHaveLength(2)
    expect(SEARCH_QUERIES.filter((item) => item.expect === 'none')).toHaveLength(1)
  })

  it('requires finite timing on every search reply', () => {
    const marks = [mark({ ok: true, elapsed: 5 }), mark({ ok: true, elapsed: Number.NaN })]
    expect(() => assertTimedSearchReplies(marks, 2)).toThrow(/finite reader timing/)
  })
})
