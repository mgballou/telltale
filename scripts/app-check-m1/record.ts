// `scan-video`: the app on the generated corpus, for a short video. A scan with
// progress, the Sources screen, a relabel, and "Rescan all".
//
//   node scripts/app-check-m1/record.mjs [--exe <runs.exe>]   the whole job, from WSL
//   node scripts/app-check.mjs scan-video --record 90              the check alone
//
// The check (default export, registered by `scripts/app-check/checks/scan-video.ts`) runs under
// Windows Node next to the app. A fresh profile starts on your real WSL folders, so before the
// demo the check closes them in Rust, leaves the page for `about:blank` (the reader stops
// with it), writes the corpus and a sources config that names only the corpus folders, and
// opens the app again. It prints the demo's start and end in ms from the check's start.
//
// `main` (run by `record.mjs` under WSL Node) runs the check with `--record`, cuts the MP4 to
// the demo window, so no frame from before the switch is kept, checks the cut with `ffprobe`,
// and writes the video, stills and `recording.json` into `cut/` in the check's output folder.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { writeCorpus } from './corpus.ts'
import type { CorpusSource } from './corpus.ts'
import { openSources, readScreen, settled, sleep, until } from './sources.ts'
import type { ScreenSeen } from './sources.ts'

/** The corpus on the Windows disk, at a path that names no person or machine. */
const CORPUS_ROOT = 'C:\\rx-demo'
/**
 * The share of `CORPUS_PLAN`'s sessions to write. With `wsl.exe` starting promptly, 176 files
 * (0.35) scanned in 4 s and the demo ran 14 s; when `wsl.exe` stalled, 500 files (1.0) took
 * 72 s. The full corpus and the holds below aim at 30 to 60 s; `record.mjs` checks the cut.
 */
const CORPUS_SCALE = 1
/** How long the video rests on each result, so a person can read it. */
const HOLD_MS = 3500
const RELABEL_FROM = 'ci-vm-02'
const RELABEL_TO = 'build-vm'
const DEMO_LINE = 'demo window'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

async function invoke(ctx: CheckContext, command: string, args: Record<string, unknown>): Promise<unknown> {
  const answer: unknown = await ctx.page.evaluate(`(async () => {
    try {
      return { ok: await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) }
    } catch (thrown) {
      return { error: typeof thrown === 'string' ? thrown : String(thrown) }
    }
  })()`)
  if (!isRecord(answer)) throw new Error(`${command}: the page answered ${JSON.stringify(answer)}`)
  if ('error' in answer) throw new Error(`${command} refused: ${String(answer['error'])}`)
  return answer['ok']
}

function corpusConfig(sources: readonly CorpusSource[]): string {
  const now = Date.now()
  return `${JSON.stringify(
    {
      format: 1,
      sources: sources.map((s) => ({ id: '', rootPath: s.root, runner: s.runner, label: s.label, host: { kind: 'windows' }, addedAt: now, lastScannedAt: null })),
    },
    null,
    2,
  )}\n`
}

const rowsLine = (s: ScreenSeen): string =>
  s.rows.map((r) => `${r.label} ${r.runner}: ${r.files} files, ${r.size}, ${r.range}, ${r.status}`).join('; ')

async function run(ctx: CheckContext): Promise<void> {
  const t0 = Date.now()
  const appUrl = ctx.page.url().split('#')[0] ?? ''
  if (!/^https?:\/\/tauri\.localhost/.test(appUrl) && !appUrl.startsWith('tauri:')) throw new Error(`The app page is at ${appUrl}`)

  await ctx.step('close your folders and leave the page', async () => {
    await ctx.page.getByTestId('app-name').waitFor()
    const held = await invoke(ctx, 'source_folders', {})
    const paths = Array.isArray(held) ? held.flatMap((f: unknown) => (isRecord(f) && typeof f['path'] === 'string' ? [f['path']] : [])) : []
    for (const path of paths) await invoke(ctx, 'remove_source_folder', { path })
    ctx.info('folders closed', String(paths.length))
    await ctx.page.goto('about:blank')
  })

  const sources = await ctx.step('write the generated corpus and a config naming only it', () => {
    const written = writeCorpus(CORPUS_ROOT, CORPUS_SCALE)
    for (const s of written) ctx.info(`corpus ${s.label} ${s.runner}`, `${String(s.files)} files, ${(s.bytes / 1e6).toFixed(1)} MB, ${String(s.malformedLines)} malformed lines`)
    mkdirSync(join(ctx.profile, 'config'), { recursive: true })
    writeFileSync(join(ctx.profile, 'config', 'sources.json'), corpusConfig(written))
    rmSync(join(ctx.profile, 'data', 'scan-index.json'), { force: true })
    return Promise.resolve(written)
  })

  const start = Date.now() - t0
  let rowsAt: number | null = null
  await ctx.step('the app opens on the corpus and scans it with progress', async () => {
    await ctx.page.goto(`${appUrl}#/sources`)
    await openSources(ctx)
    const opened = Date.now()
    let shot = false
    const seen = await until('the three corpus sources settle', ctx.timeoutSeconds, async () => {
      const s = await readScreen(ctx)
      if (s.rows.some((r) => !r.path.includes('rx-demo'))) throw new Error('A row outside the corpus is on screen')
      if (rowsAt === null && s.rows.length === sources.length) rowsAt = Date.now() - t0
      if (!shot && s.rows.length === sources.length && s.rows.some((r) => r.state === 'scanning' && /\d/.test(r.status))) {
        shot = true
        ctx.info('still', await ctx.screenshot('01-scanning'))
      }
      return settled(s, sources.length) ? s : undefined
    })
    ctx.timing('open to every row settled', Date.now() - opened)
    if (rowsAt !== null) ctx.timing('app opened to the rows showing', rowsAt - start)
    ctx.info('rows', rowsLine(seen))
    if (!shot) ctx.info('still', 'the scan ended before a row showed its progress')
  })
  await sleep(HOLD_MS)
  ctx.info('still', await ctx.screenshot('02-sources'))

  await ctx.step(`relabel ${RELABEL_FROM} to ${RELABEL_TO}`, async () => {
    const s = await readScreen(ctx)
    const row = s.rows.find((r) => r.label === RELABEL_FROM)
    if (row === undefined) throw new Error(`No row labeled ${RELABEL_FROM}`)
    const tr = ctx.page.locator(`tr[data-row-id="${row.id}"]`)
    await tr.hover()
    await sleep(1500)
    await tr.getByRole('button', { name: `Edit label for ${row.path}` }).click()
    const field = tr.getByRole('textbox', { name: 'Label' })
    await field.fill('')
    await field.pressSequentially(RELABEL_TO, { delay: 180 })
    await sleep(900)
    await field.press('Enter')
    await until('the new label shows', 10, async () => ((await readScreen(ctx)).rows.some((r) => r.label === RELABEL_TO) ? true : undefined))
  })
  await sleep(HOLD_MS)
  ctx.info('still', await ctx.screenshot('03-relabeled'))

  await ctx.step('Rescan all shows progress and settles', async () => {
    await ctx.page.getByRole('button', { name: 'Rescan all' }).click()
    await until('a row scanning', 15, async () => ((await readScreen(ctx)).rows.some((r) => r.state === 'scanning') ? true : undefined))
    const seen = await until('every row settled again', ctx.timeoutSeconds, async () => {
      const s = await readScreen(ctx)
      return settled(s, sources.length) ? s : undefined
    })
    ctx.info('rows after rescan', rowsLine(seen))
  })
  await sleep(HOLD_MS)
  ctx.info('still', await ctx.screenshot('04-rescanned'))

  await ctx.step(`rescan the ${RELABEL_TO} row alone`, async () => {
    const row = (await readScreen(ctx)).rows.find((r) => r.label === RELABEL_TO)
    if (row === undefined) throw new Error(`No row labeled ${RELABEL_TO}`)
    const tr = ctx.page.locator(`tr[data-row-id="${row.id}"]`)
    await tr.hover()
    await sleep(1200)
    await tr.getByRole('button', { name: `Rescan ${row.path}` }).click()
    await until('the row settles', ctx.timeoutSeconds, async () => {
      const s = await readScreen(ctx)
      return settled(s, sources.length) ? s : undefined
    })
  })
  await sleep(HOLD_MS)
  // The video starts 1.5 s before the rows show: the loading rows before that are the same
  // frame for as long as the launch takes (see `open to the rows showing`).
  const cutFrom = rowsAt === null ? start : Math.max(start, rowsAt - 1500)
  ctx.info(DEMO_LINE, `start ${String(cutFrom)} ms, end ${String(Date.now() - t0)} ms; app opened at ${String(start)} ms`)
}

export default defineCheck({
  description: 'Record the app on the generated corpus: a scan with progress, the Sources screen, a relabel and Rescan all (use record.mjs to cut it).',
  run,
})

// ---- WSL side: run the check, cut the video, write the cut's files ----

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const RECORD_SECONDS = 120

function ffprobeSeconds(file: string): number {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  const seconds = Number(r.stdout.trim())
  if (r.status !== 0 || !Number.isFinite(seconds)) throw new Error(`ffprobe could not read ${file}: ${r.stderr.trim()}`)
  return seconds
}

function ffmpeg(args: readonly string[]): void {
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { encoding: 'utf8', timeout: 600_000 })
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr.trim().slice(-400)}`)
}

/** Runs the check, echoing its lines, and returns them. */
function runCheck(extra: readonly string[]): Promise<{ readonly code: number; readonly lines: readonly string[] }> {
  return new Promise((resolve) => {
    const args = [join(REPO, 'scripts', 'app-check.mjs'), 'scan-video', '--record', String(RECORD_SECONDS), '--timeout', '300', '--lock-timeout', '2700', ...extra]
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] })
    const lines: string[] = []
    let rest = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      process.stdout.write(chunk)
      const parts = (rest + chunk).split('\n')
      rest = parts.pop() ?? ''
      lines.push(...parts)
    })
    child.on('close', (code) => {
      if (rest !== '') lines.push(rest)
      resolve({ code: code ?? 1, lines })
    })
  })
}

/** The longest the cut may run; a longer demo plays faster to fit, and `recording.json` says so. */
const MAX_SECONDS = 58

/**
 * `record.mjs [--exe <runs.exe>]` runs the check and cuts its video. `record.mjs --recut <log>`
 * cuts again from a log `record.mjs` wrote earlier, whose output folder still holds the video.
 */
export async function main(argv: readonly string[]): Promise<number> {
  const recut = argv[0] === '--recut' ? argv[1] : undefined
  const passed = recut === undefined ? await runCheck(argv) : { code: 0, lines: readFileSync(recut, 'utf8').split('\n') }
  if (passed.code !== 0) {
    console.error('record: the check failed; nothing was cut')
    return 1
  }
  const outLine = passed.lines.find((l) => l.includes('output folder:'))
  const out = outLine?.split('output folder:')[1]?.trim()
  const demo = passed.lines.find((l) => l.includes(`${DEMO_LINE}:`))
  const match = demo === undefined ? null : /start (\d+) ms, end (\d+) ms/.exec(demo)
  if (out === undefined || match === null) {
    console.error('record: the check printed no output folder or demo window')
    return 1
  }
  const video = readdirSync(out).find((f) => f.endsWith('.mp4'))
  if (video === undefined) {
    console.error(`record: no MP4 in ${out}`)
    return 1
  }
  // Frames count from the recorder's start, a moment before the check's; starting the cut
  // 0.4 s late keeps it inside the corpus part, after the blank page.
  const from = Number(match[1]) / 1000 + 0.4
  const to = Number(match[2]) / 1000 + 0.2
  const cutDir = join(out, 'cut')
  mkdirSync(join(cutDir, 'img'), { recursive: true })
  const cut = join(cutDir, 'm1-sources.mp4')
  // When wsl.exe is slow the scan stretches the demo past a minute; play it faster to fit.
  const speed = Math.max(1, (to - from) / MAX_SECONDS)
  const filters = `${speed > 1 ? `setpts=PTS/${speed.toFixed(3)},` : ''}scale='min(1280,iw)':-2`
  ffmpeg(['-ss', from.toFixed(2), '-to', to.toFixed(2), '-i', join(out, video), '-vf', filters, '-r', '30', '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', cut])
  const seconds = ffprobeSeconds(cut)
  const stills = readdirSync(out).filter((f) => /^0\d-.*\.png$/.test(f)).sort()
  for (const png of stills) ffmpeg(['-i', join(out, png), '-q:v', '4', join(cutDir, 'img', png.replace(/\.png$/, '.jpg'))])
  const facts = passed.lines.filter((l) => /^\s+(info|time)\s/.test(l) && !l.includes('still:')).map((l) => l.trim())
  writeFileSync(
    join(cutDir, 'recording.json'),
    `${JSON.stringify({ video: 'm1-sources.mp4', seconds: Number(seconds.toFixed(1)), speed: Number(speed.toFixed(2)), cut: { from, to }, source: basename(out), stills: stills.map((s) => s.replace(/\.png$/, '.jpg')), facts }, null, 2)}\n`,
  )
  console.log(`record: ${cut} is ${seconds.toFixed(1)} s (ffprobe) at ${speed.toFixed(2)}x speed; stills: ${stills.join(', ')}`)
  if (seconds < 30 || seconds > 60) {
    console.error(`record: the cut is ${seconds.toFixed(1)} s; it should run 30 to 60 s`)
    return 1
  }
  if (!existsSync(cut)) return 1
  return 0
}
