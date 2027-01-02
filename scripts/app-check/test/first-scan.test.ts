import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { holdSources, judgeFirstScan, keepWarmSeed, movementOf, type FirstScan } from '../../app-check-m1/first-scan.ts'

describe('the 10,000-run first scan', () => {
  const passing: FirstScan = { manifestRuns: 10_000, savedRuns: 10_000, wallMs: 29_999, peakBytes: 999_999_999, processes: 6 }

  it('passes under both targets with every run saved', () => {
    expect(() => {
      judgeFirstScan(passing)
    }).not.toThrow()
  })

  it('reports a wrong saved count and judges no target on it', () => {
    expect(() => {
      judgeFirstScan({ ...passing, savedRuns: 9999, wallMs: 60_000, peakBytes: 2_000_000_000 })
    }).toThrow(/^The 10,000-run corpus wrote 10000 runs; the snapshot saved 9999$/)
  })

  it('refuses a manifest of any other size', () => {
    expect(() => {
      judgeFirstScan({ ...passing, manifestRuns: 9999, savedRuns: 9999 })
    }).toThrow(/corpus wrote 9999 runs/)
  })

  it('fails at exactly 30 seconds', () => {
    expect(() => {
      judgeFirstScan({ ...passing, wallMs: 30_000 })
    }).toThrow(/time 30\.0 s is not under 30 s/)
  })

  it('fails at exactly 1 GB', () => {
    expect(() => {
      judgeFirstScan({ ...passing, peakBytes: 1_000_000_000 })
    }).toThrow(/peak 1000\.0 MB is not under 1 GB/)
  })

  it('fails when Windows gave no memory sample', () => {
    for (const missing of [{ processes: 0 }, { peakBytes: 0 }]) {
      expect(() => {
        judgeFirstScan({ ...passing, ...missing })
      }).toThrow(/did not report/)
    }
  })

  it('names every missed target', () => {
    expect(() => {
      judgeFirstScan({ ...passing, wallMs: 60_000, peakBytes: 2_000_000_000 })
    }).toThrow(/time 60\.0 s.*; peak 2000\.0 MB/)
  })
})

describe('the warm seed a cold scan keeps', () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const temp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'first-scan-'))
    made.push(dir)
    return dir
  }
  const profile = (label: string): string => {
    const dir = temp()
    mkdirSync(join(dir, 'data'))
    mkdirSync(join(dir, 'config'))
    writeFileSync(join(dir, 'data', 'scan-index.json'), `${label} snapshot`)
    writeFileSync(join(dir, 'data', 'wsl-index-Example.json'), `${label} index`)
    writeFileSync(join(dir, 'config', 'sources.json'), `${label} sources`)
    return dir
  }
  const read = (dir: string): Record<string, string> =>
    Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), 'utf8')]))

  it('keeps what an ordinary cold scan made', () => {
    const seed = join(temp(), 'scan-check')
    keepWarmSeed(profile('ordinary'), join(seed, 'scan-index.json'), false)
    expect(read(seed)).toEqual({
      'scan-index.json': 'ordinary snapshot',
      'sources.json': 'ordinary sources',
      'wsl-index-Example.json': 'ordinary index',
    })
  })

  it('is left alone by a corpus check', () => {
    const seed = join(temp(), 'scan-check')
    keepWarmSeed(profile('ordinary'), join(seed, 'scan-index.json'), false)
    const before = read(seed)
    keepWarmSeed(profile('corpus'), join(seed, 'scan-index.json'), true)
    expect(read(seed)).toEqual(before)
  })
})

describe('how the count moved', () => {
  const at = (ms: number, sourceId: string, filesDone: number, runsIndexed = 0) => ({ at: 1000 + ms, sourceId, filesDone, runsIndexed })

  it('finds the longest time the count stood still, and when it began', () => {
    const moved = movementOf([at(100, 'a', 1), at(200, 'a', 2), at(900, 'a', 2), at(1500, 'b', 4), at(1600, 'a', 2, 1)], 1000, 2700)
    expect(moved).toEqual({ longestStillMs: 1300, stillFromMs: 200, backward: 0, firstRunMs: 1600, lastOpenedMs: 1500 })
  })

  it('counts the start and the end of the scan as standing still too', () => {
    expect(movementOf([at(500, 'a', 1)], 1000, 1600)).toMatchObject({ longestStillMs: 500, stillFromMs: 0 })
    expect(movementOf([at(100, 'a', 1)], 1000, 3000)).toMatchObject({ longestStillMs: 1900, stillFromMs: 100, firstRunMs: null })
    expect(movementOf([], 1000, 3000)).toMatchObject({ longestStillMs: 2000 })
  })

  it('counts each time a source went backward', () => {
    expect(movementOf([at(10, 'a', 5), at(20, 'b', 1), at(30, 'a', 4), at(40, 'b', 1, 2), at(50, 'b', 1, 1)], 1000, 1100).backward).toBe(2)
  })
})

describe('a profile whose sources wait', () => {
  it('starts with none, then has its own list back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'first-scan-hold-'))
    try {
      const config = join(dir, 'sources.json')
      writeFileSync(config, '{"format":1,"sources":[{"id":"claude-local"}]}')
      const putBack = holdSources(config)
      expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ format: 1, sources: [] })
      putBack()
      expect(readFileSync(config, 'utf8')).toBe('{"format":1,"sources":[{"id":"claude-local"}]}')
      expect(readdirSync(dir)).toEqual(['sources.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
