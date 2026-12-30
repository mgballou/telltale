// Servers a check needs beside the app. They run in WSL, where this repo's packages are
// installed; Windows reaches them on localhost. The host starts one before the driver and stops it
// however the check ends.

import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export interface Companion {
  /** What the server answers on, from Windows and from WSL. */
  readonly url: string
  stop(): Promise<void>
}

const START_LIMIT_MS = 60_000

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => {
        if (address === null || typeof address === 'string') reject(new Error('no free port'))
        else resolve(address.port)
      })
    })
  })
}

function stopped(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    child.once('exit', () => { resolve() })
    child.kill('SIGTERM')
  })
}

/** The share server on a Postgres of its own, whose data goes when it stops. */
async function shareServer(repoRoot: string): Promise<Companion> {
  const build = spawnSync('pnpm', ['--dir', repoRoot, '--filter', 'share-server', 'build'], { encoding: 'utf8' })
  if (build.status !== 0) throw new Error(`the share server did not build:\n${build.stdout}${build.stderr}`)
  const port = await freePort()
  const url = `http://localhost:${String(port)}`
  const child = spawn(process.execPath, ['--experimental-strip-types', join(repoRoot, 'apps', 'share-server', 'dev', 'dev.ts')], {
    env: { ...process.env, PORT: String(port), PUBLIC_URL: url },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const said: string[] = []
  child.stderr.on('data', (chunk: Buffer) => { said.push(chunk.toString('utf8')) })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`no answer in ${String(START_LIMIT_MS / 1000)} s`)) }, START_LIMIT_MS)
      child.once('error', reject)
      child.once('exit', (code) => { reject(new Error(`it exited with code ${String(code)}`)) })
      createInterface({ input: child.stdout }).on('line', (line) => {
        said.push(`${line}\n`)
        if (!line.startsWith('Share server on ')) return
        clearTimeout(timer)
        resolve()
      })
    })
  } catch (err) {
    await stopped(child)
    throw new Error(`the share server did not start: ${err instanceof Error ? err.message : String(err)}\n${said.join('')}`, { cause: err })
  }
  return { url, stop: () => stopped(child) }
}

/** The server each check needs, by the check's name. */
const COMPANIONS: Readonly<Record<string, (repoRoot: string) => Promise<Companion>>> = { share: shareServer }

export async function companionFor(check: string, repoRoot: string): Promise<Companion | null> {
  return (await COMPANIONS[check]?.(repoRoot)) ?? null
}
