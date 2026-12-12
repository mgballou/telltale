import { describe, expect, it } from 'vitest'

import { assertExpectedSearchMatch } from '../../app-check-m2/search-api.ts'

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
    expect(() => assertExpectedSearchMatch({ matched: 1 }, 'none')).toThrow(/unexpectedly matched/)
  })
})
