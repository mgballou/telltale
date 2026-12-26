import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { judgeFirstScan, keepWarmSeed, type FirstScan } from '../../app-check-m1/first-scan.ts'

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
