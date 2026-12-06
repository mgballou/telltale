/**
 * The Node-only half of transcript location: picks one live pane's transcript
 * file by `paneCreatedAt`. Uses `node:fs/promises` for `birthtimeMs`, which
 * `FileAccess` intentionally omits. `TranscriptMeter` lives in `../transcript.ts`.
 */

import { readdir, stat } from 'node:fs/promises'

import type { Instant } from '../primitives.js'

/* -------------------------------------------------------------- locating -- */

/**
 * Which file belongs to this agent. `unlocated` carries the reason, so a
 * missing measurement says what went wrong and is never a zero.
 */
export type Located =
  | { readonly kind: 'located'; readonly path: string }
  | { readonly kind: 'unlocated'; readonly why: string }

/**
 * **There is deliberately no newest-file fallback.** A guess that looks like a
 * measurement is the failure this file exists to remove. The discriminator is
 * the pane's creation time: a session file created at or after the pane was
 * created, in that pane's own cwd slug, belongs to that pane. Exactly one is an
 * identification; none or several is `unlocated` with the count, and never a
 * pick.
 *
 * `birthtime` is what a session file's creation actually is. Platforms that do
 * not record one report zero, and there the last modification stands in: a
 * finished older session in the same directory has an old mtime and is filtered
 * out just the same.
 *
 * Slated to be dropped: it picks one live pane's file by `paneCreatedAt`. Kept here only
 * until the run explorer has no caller for it.
 */
export async function locateTranscript(dir: string, paneCreatedAt: Instant): Promise<Located> {
  let names: readonly string[]
  try {
    names = await readdir(dir)
  } catch {
    return { kind: 'unlocated', why: `no transcript directory at ${dir}` }
  }

  const candidates: string[] = []
  let considered = 0
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    considered += 1

    const path = `${dir}/${name}`
    const created = await createdAt(path)
    if (created === null || created < paneCreatedAt) continue
    candidates.push(path)
  }

  const only = candidates[0]
  if (only === undefined) {
    return {
      kind: 'unlocated',
      why: `none of the ${String(considered)} transcripts in ${dir} was created after this pane was`,
    }
  }
  if (candidates.length > 1) {
    return {
      kind: 'unlocated',
      why: `${String(candidates.length)} transcripts in ${dir} were created after this pane was`,
    }
  }
  return { kind: 'located', path: only }
}

async function createdAt(path: string): Promise<number | null> {
  try {
    const info = await stat(path)
    return info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs
  } catch {
    return null
  }
}
