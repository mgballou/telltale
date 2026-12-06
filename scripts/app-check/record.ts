// Join CDP screencast frames into an MP4 with ffmpeg, then measure it with ffprobe.

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { FrameManifest } from './events.ts'

const run = promisify(execFile)

export interface Measured {
  readonly seconds: number
  readonly width: number
  readonly height: number
  readonly codec: string
  readonly bytes: number
}

/**
 * An ffmpeg concat list. Screencast frames arrive only when the window changes,
 * so each frame lasts until the next one, and the last lasts until the recording ends.
 */
export function concatList(manifest: FrameManifest): string {
  const lines = ['ffconcat version 1.0']
  const frames = manifest.frames
  frames.forEach((frame, i) => {
    const until = i + 1 < frames.length ? (frames[i + 1]?.tMs ?? manifest.endMs) : manifest.endMs
    const seconds = Math.max(until - frame.tMs, 1) / 1000
    lines.push(`file '${frame.file.replaceAll("'", "'\\''")}'`, `duration ${seconds.toFixed(3)}`)
  })
  // The concat demuxer ignores the last duration unless its file repeats.
  const last = frames.at(-1)
  if (last !== undefined) lines.push(`file '${last.file.replaceAll("'", "'\\''")}'`)
  return `${lines.join('\n')}\n`
}

export function evenSize(width: number, height: number): { width: number; height: number } {
  return { width: Math.max(2, width - (width % 2)), height: Math.max(2, height - (height % 2)) }
}

export interface Probe {
  readonly seconds: number
  readonly width: number
  readonly height: number
  readonly codec: string
}

export function parseProbe(json: string, needDuration = true): Probe {
  const raw: unknown = JSON.parse(json)
  if (typeof raw !== 'object' || raw === null) throw new Error('ffprobe printed no JSON object')
  const streams = 'streams' in raw && Array.isArray(raw.streams) ? (raw.streams as unknown[]) : []
  const stream = streams.find(
    (s): s is Record<string, unknown> => typeof s === 'object' && s !== null && 'width' in s,
  )
  const format = 'format' in raw && typeof raw.format === 'object' && raw.format !== null ? raw.format : null
  const duration = format !== null && 'duration' in format ? Number(format.duration) : NaN
  const width = Number(stream?.['width'])
  const height = Number(stream?.['height'])
  if ((needDuration && !Number.isFinite(duration)) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new Error('ffprobe reported no video stream or length')
  }
  return { seconds: duration, width, height, codec: String(stream?.['codec_name'] ?? 'unknown') }
}

export async function probe(file: string, needDuration = true): Promise<Probe> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_name,width,height',
    '-of', 'json',
    file,
  ])
  return parseProbe(stdout, needDuration)
}

/** Encode `frames/` under `dir` into `output`, and measure the result. */
export async function encode(dir: string, manifest: FrameManifest, output: string): Promise<Measured> {
  const first = manifest.frames[0]
  if (first === undefined) throw new Error('The recording captured no frames')
  const firstProbe = await probe(join(dir, first.file), false)
  const { width, height } = evenSize(firstProbe.width, firstProbe.height)
  const list = join(dir, 'frames.ffconcat')
  await fs.writeFile(list, concatList(manifest))
  await run('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'concat', '-safe', '0', '-i', list,
    '-vf', `fps=30,scale=${String(width)}:${String(height)}:force_original_aspect_ratio=decrease,pad=${String(width)}:${String(height)}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-movflags', '+faststart',
    output,
  ])
  const measured = await probe(output)
  const { size } = await fs.stat(output)
  return { ...measured, bytes: size }
}
