// The host's last step: stop the app when its driver died without reporting `done`, and leave
// the pid alone once it did, since Windows may have given it to another program.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { main } from '../host.ts'

const fake = vi.hoisted(() => ({ root: '', driver: '', killed: [] as (readonly string[])[] }))

// Windows Node is a shell that prints the driver's lines, and taskkill only takes notes.
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return {
    ...real,
    spawn: () => real.spawn('sh', ['-c', fake.driver], { stdio: ['ignore', 'pipe', 'pipe'] }),
    spawnSync: (command: string, args: readonly string[]) => {
      if (command.endsWith('taskkill.exe')) fake.killed.push(args)
      return { status: 0 }
    },
  }
})
vi.mock('../paths.ts', async (original) => ({
  ...(await original<typeof import('../paths.ts')>()),
  toWslPath: (path: string) => path.replaceAll('\\', '/'),
  toWindowsPath: (path: string) => path,
  defaultPlaywrightDir: () => join(fake.root, 'check'),
}))

beforeEach(() => {
  fake.root = mkdtempSync(join(tmpdir(), 'runs-host-'))
  fake.killed = []
  const core = join(fake.root, 'check', 'node_modules', 'playwright-core')
  mkdirSync(core, { recursive: true })
  const pins = JSON.parse(readFileSync(new URL('../windows/package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> }
  writeFileSync(join(core, 'package.json'), JSON.stringify({ version: pins.dependencies['playwright-core'] }))
  writeFileSync(join(fake.root, 'runs.exe'), '')
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(fake.root, { recursive: true, force: true })
})

const LAUNCH = '{"kind":"launch","pid":4242,"port":9222}'
const FAILED = '{"kind":"step","name":"a step","ok":false,"ms":1,"error":"no"}'

async function run(...lines: readonly string[]): Promise<number> {
  fake.driver = `${lines.map((line) => `echo '${line}'`).join('\n')}\nexit 1`
  const desktop = { ask: () => Promise.resolve({ session: 1 }), sockets: () => [], freeKb: () => Promise.resolve(null) }
  return main(['smoke', '--no-lock', '--out', join(fake.root, 'out'), '--exe', join(fake.root, 'runs.exe')], desktop)
}

it('stops the app of a driver that died before it reported done', async () => {
  expect(await run(LAUNCH)).toBe(1)
  expect(fake.killed).toEqual([['/PID', '4242', '/T', '/F']])
})

it('leaves the pid alone after a failed check whose driver reported done', async () => {
  expect(await run(LAUNCH, FAILED, '{"kind":"done","ok":false}')).toBe(1)
  expect(fake.killed).toEqual([])
})
