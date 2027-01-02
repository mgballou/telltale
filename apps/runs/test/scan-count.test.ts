import type { ScanProgress, SourceId } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import { scanCountText } from '../src/components/scan-count'

const A = 'claude-local' as SourceId
const B = 'codex-local' as SourceId
const at = (sourceId: SourceId, p: Partial<ScanProgress>): ScanProgress => ({
  sourceId,
  filesDone: 0,
  filesTotal: null,
  bytesDone: 0,
  bytesTotal: null,
  runsIndexed: 0,
  ...p,
})
const text = (a: Partial<ScanProgress> | null, b: Partial<ScanProgress> | null): string =>
  scanCountText(new Map([[A, a === null ? null : at(A, a)], [B, b === null ? null : at(B, b)]]))

describe('scanCountText', () => {
  it('says the logs are being found until a source knows its own', () => {
    expect(text(null, null)).toBe('Finding logs…')
    expect(text({}, null)).toBe('Finding logs…')
  })

  it('calls the total open while any source is still looking', () => {
    expect(text({ filesDone: 40, filesTotal: 900 }, {})).toBe('40 of 900 logs opened, more being found · 0 runs ready')
    expect(text({ filesDone: 40, filesTotal: 900 }, { filesDone: 1, filesTotal: 100, runsIndexed: 1 })).toBe('41 of 1,000 logs opened · 1 run ready')
  })

  it('counts runs once every log is open, then says it is saving', () => {
    const done = { filesDone: 900, filesTotal: 900, bytesDone: 10, bytesTotal: 10, runsIndexed: 800 }
    expect(text(done, { filesDone: 100, filesTotal: 100, bytesDone: 3, bytesTotal: 7, runsIndexed: 40 })).toBe('1,000 logs opened · 840 runs ready')
    expect(text(done, { filesDone: 100, filesTotal: 100, bytesTotal: 7, bytesDone: 7, runsIndexed: 90 })).toBe('890 runs ready. Saving the index…')
    expect(scanCountText(new Map([[A, at(A, done)]]), true, 2_400)).toBe('800 runs ready. Saving the index… 2 s')
  })

  it('says a rescan checks logs, and leaves out runs already on screen', () => {
    const rescan = (p: Partial<ScanProgress>): string => scanCountText(new Map([[A, at(A, p)]]), false)
    expect(rescan({ filesDone: 1204, filesTotal: 12_972, runsIndexed: 900 })).toBe('1,204 of 12,972 logs checked')
    expect(rescan({ filesDone: 9, filesTotal: 9, bytesDone: 0, bytesTotal: 0, runsIndexed: 9 })).toBe('Saving the index…')
  })
})
