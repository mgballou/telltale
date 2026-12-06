// The WSL reader's command: `node wsl-reader.mjs --job <job file>`. The app writes the
// job and this file on the Windows disk and starts it through `wsl.exe` (see
// `src-tauri/src/wsl_reader.rs`); a person can run the same command in a WSL shell.
//
// It prints one JSON line per event on stdout (`job.ts`), keeps one lock per index file,
// and stops, keeping what it finished, when its stdin closes: the app ends a scan by
// closing the pipe or killing `wsl.exe`, and either one closes stdin here. In a shell,
// `--ignore-stdin` turns that off.

import { execFileSync } from 'node:child_process'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'

import { nodeFileAccess } from 'agent-logs/node'

import type { WslLine } from '../src/reader/wsl-job'
import { EXIT, jobOf } from '../src/reader/wsl-job'
import { runJob, wslHost } from './reader'

const print = (line: WslLine): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`)
}

/** A Windows path (`C:\...`) as WSL sees it, through `wslpath`, which knows the mount root. */
function posixPathOf(path: string): string {
  if (path.startsWith('/')) return path
  return execFileSync('wslpath', ['-u', path], { encoding: 'utf8' }).trim()
}

/** The `code` of a thrown Node error, such as `EEXIST`. */
const codeOf = (thrown: unknown): unknown => (thrown instanceof Error && 'code' in thrown ? thrown.code : undefined)

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (thrown) {
    return codeOf(thrown) === 'EPERM'
  }
}

/** Takes `<index>.lock`, or names the live reader that holds it. A dead holder's lock is taken over. */
async function lock(path: string): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; pid: number }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, 'wx')
      await handle.writeFile(String(process.pid))
      await handle.close()
      return { ok: true, release: () => rm(path, { force: true }) }
    } catch (thrown) {
      if (codeOf(thrown) !== 'EEXIST') throw thrown
      const pid = Number.parseInt(await readFile(path, 'utf8').catch(() => ''), 10)
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) return { ok: false, pid }
      await rm(path, { force: true })
    }
  }
  return { ok: false, pid: 0 }
}

async function main(argv: readonly string[]): Promise<number> {
  const at = argv.indexOf('--job')
  const jobPath = at >= 0 ? argv[at + 1] : undefined
  if (jobPath === undefined) {
    process.stderr.write('usage: node wsl-reader.mjs --job <job file>\n')
    return EXIT.usage
  }
  let parsed: ReturnType<typeof jobOf>
  try {
    parsed = jobOf(JSON.parse(await readFile(posixPathOf(jobPath), 'utf8')))
  } catch (thrown) {
    print({ type: 'failed', why: `the job could not be read: ${thrown instanceof Error ? thrown.message : String(thrown)}` })
    return EXIT.failed
  }
  if (!parsed.ok) {
    print({ type: 'failed', why: parsed.why })
    return EXIT.failed
  }
  const job = parsed.job
  const indexPath = posixPathOf(job.index)
  await mkdir(dirname(indexPath), { recursive: true })

  const held = await lock(`${indexPath}.lock`)
  if (!held.ok) {
    print({ type: 'busy', pid: held.pid })
    return EXIT.busy
  }

  const stop = new AbortController()
  const onEnd = (): void => {
    stop.abort()
  }
  if (!argv.includes('--ignore-stdin')) {
    process.stdin.on('end', onEnd)
    process.stdin.on('close', onEnd)
    process.stdin.resume()
  }
  try {
    const outcome = await runJob(job, {
      files: nodeFileAccess(),
      host: wslHost(),
      clock: () => performance.now(),
      now: () => Date.now(),
      print,
      signal: stop.signal,
      store: {
        read: async () => {
          try {
            return await readFile(indexPath)
          } catch {
            return null
          }
        },
        write: async (bytes) => {
          const temp = `${indexPath}.${String(process.pid)}.tmp`
          await writeFile(temp, bytes)
          await rename(temp, indexPath)
        },
      },
    })
    return outcome === 'done' ? EXIT.done : outcome === 'cancelled' ? EXIT.cancelled : EXIT.failed
  } finally {
    process.stdin.off('end', onEnd)
    process.stdin.off('close', onEnd)
    process.stdin.pause()
    process.stdin.destroy()
    await held.release()
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (thrown: unknown) => {
    print({ type: 'failed', why: thrown instanceof Error ? thrown.message : String(thrown) })
    process.exitCode = EXIT.failed
  },
)
