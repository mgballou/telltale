/**
 * The line reader's core (`file-access.ts`), with each line's byte range on request.
 */

import { InvalidQuantity } from './errors.js'
import type { FileAccess, LineChunk, ReadLinesOptions } from './file-access.js'
import type { AbsPath } from './primitives.js'

export interface LineRanges extends LineChunk {
  /** Each line's first byte; empty unless asked for. */
  readonly lineStarts: readonly number[]
}

const DEFAULT_CHUNK_BYTES = 64 * 1024

function checkedByteOffset(value: number, what: string): number {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite(what, value)
  if (!Number.isInteger(value)) throw InvalidQuantity.notInteger(what, value)
  if (value < 0) throw InvalidQuantity.negative(what, value)
  return value
}

function checkedChunkBytes(value: number): number {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite('A chunk size', value)
  if (!Number.isInteger(value)) throw InvalidQuantity.notInteger('A chunk size', value)
  if (value < 1) throw InvalidQuantity.outOfRange('A chunk size', value, 1, Number.MAX_SAFE_INTEGER)
  return value
}

/**
 * `readLines`, and each line's first byte when `wantStarts`: a line ends a byte before the
 * next starts, or a byte before `endOffset`. Kept out of the package's exports, whose
 * `readLines` keeps its signature; `openRun` uses the starts.
 *
 * Reads forward from `from`; the last chunk stops at the last complete line.
 *
 * Trailing bytes with no `\n` are held back so a file caught mid-write can be
 * resumed from the last chunk's `endOffset`. Decodes UTF-8 with `stream: true`
 * so multi-byte characters split across chunk boundaries never break.
 */
export async function* readLineRanges(
  files: Pick<FileAccess, 'readRange'>,
  path: AbsPath,
  from: number,
  options: ReadLinesOptions | undefined,
  wantStarts: boolean,
  onRawBytes?: (bytes: Uint8Array, lastNewline: number) => void,
): AsyncIterable<LineRanges> {
  let offset = checkedByteOffset(from, 'A byte offset')
  const chunkBytes = checkedChunkBytes(options?.chunkBytes ?? DEFAULT_CHUNK_BYTES)
  const signal = options?.signal

  const decoder = new TextDecoder('utf-8')
  let lineStartByte = offset
  let pending = ''

  for (;;) {
    signal?.throwIfAborted()
    const bytes = await files.readRange(path, offset, chunkBytes)
    signal?.throwIfAborted()
    if (bytes.length === 0) break

    const chunkStart = offset
    offset += bytes.length

    const lastNewline = bytes.lastIndexOf(0x0a)
    onRawBytes?.(bytes, lastNewline)
    if (lastNewline < 0) {
      pending += decoder.decode(bytes, { stream: true })
      if (bytes.length < chunkBytes) break
      continue
    }

    const completed = pending + decoder.decode(bytes.subarray(0, lastNewline + 1), { stream: true })
    const endOffset = chunkStart + lastNewline + 1
    const startOffset = lineStartByte
    lineStartByte = endOffset
    pending = decoder.decode(bytes.subarray(lastNewline + 1), { stream: true })

    const lines = completed.slice(0, -1).split('\n')
    const lineStarts: number[] = []
    if (wantStarts) {
      // A 0x0a byte is always a newline in UTF-8, so the byte scan and the text split agree.
      lineStarts.push(startOffset)
      for (let i = bytes.indexOf(0x0a); i >= 0 && i < lastNewline; i = bytes.indexOf(0x0a, i + 1)) lineStarts.push(chunkStart + i + 1)
    }
    yield { lines, startOffset, endOffset, lineStarts }

    if (bytes.length < chunkBytes) break
  }
}
