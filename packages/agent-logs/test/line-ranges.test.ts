import { describe, expect, it } from 'vitest'

import { cutToBytes } from '../src/assemble/step-detail.js'
import { readLineRanges } from '../src/line-ranges.js'
import { absPath } from '../src/primitives.js'
import { memoryFileAccess } from './memory-file-access.js'

const PATH = absPath('/logs/a.jsonl')

describe('readLineRanges', () => {
  it("gives each line's byte range, across chunks and multi-byte characters", async () => {
    const lines = ['{"a":1}', 'é and ü', '', '漢字のテキスト', '🙂🙂', 'plain', 'x'.repeat(40)]
    const text = `${lines.join('\n')}\ntrailing with no newline`
    const bytes = new TextEncoder().encode(text)
    const files = memoryFileAccess()
    files.put(PATH, text)
    for (const chunkBytes of [3, 7, 16, 64 * 1024]) {
      const got: string[] = []
      for await (const chunk of readLineRanges(files, PATH, 0, { chunkBytes }, true)) {
        expect(chunk.lineStarts).toHaveLength(chunk.lines.length)
        for (const [i, line] of chunk.lines.entries()) {
          const start = chunk.lineStarts[i] ?? -1
          const end = (chunk.lineStarts[i + 1] ?? chunk.endOffset) - 1
          expect(new TextDecoder().decode(bytes.subarray(start, end)), `chunk ${String(chunkBytes)}`).toBe(line)
          got.push(line)
        }
      }
      expect(got).toEqual(lines)
    }
  })

  it('gives no starts unless asked', async () => {
    const files = memoryFileAccess()
    files.put(PATH, 'a\nb\n')
    for await (const chunk of readLineRanges(files, PATH, 0, undefined, false)) expect(chunk.lineStarts).toEqual([])
  })
})

describe('cutToBytes', () => {
  it('keeps short text whole', () => {
    expect(cutToBytes('héllo', 256 * 1024)).toEqual({ text: 'héllo', cut: false })
  })

  it('cuts to the byte limit, never inside a character', () => {
    const max = 256 * 1024
    for (const unit of ['é', '漢', '🙂', 'a']) {
      const { text, cut } = cutToBytes(unit.repeat(300_000), max)
      const size = new TextEncoder().encode(text).length
      expect(cut, unit).toBe(true)
      expect(size, unit).toBeLessThanOrEqual(max)
      expect(size, unit).toBeGreaterThan(max - 4)
      expect(text.includes('�'), unit).toBe(false)
    }
  })
})
