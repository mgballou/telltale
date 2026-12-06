// `files`: the built app reads the head of every log file in your three default
// sources through `agent-logs/tauri`, and its counts match `pnpm --filter scratch-report start`
// on the same folders. Reads outside the source folders are refused, and a folder added
// while the app runs becomes readable without a restart.
//
// Registered by `scripts/app-check/checks/files.ts`. Runs under Windows Node next to the app.
// The three folders are `~/.claude/projects`, `~/.codex/sessions` and
// `~/.gemini/antigravity-cli` in the WSL distro that holds this repo, reached as
// `\\wsl.localhost\<distro>\...`. The check finds them and adds them through `add_source_folder`, the
// command "Add folder" calls. It prints counts and timings only, never a path below a root.

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { isScopeRefusal, reasonOfPluginError } from '../../packages/agent-logs/src/tauri/plugin-error.ts'

type Runner = 'claude_code' | 'codex' | 'agy'
const RUNNERS: readonly Runner[] = ['claude_code', 'codex', 'agy']

interface Counts {
  readonly files: number
  readonly headsRead: number
  readonly headsUnread: number
}

interface WslPlace {
  readonly distro: string
  readonly repo: string
  readonly home: string
}

interface Row {
  readonly runner: string
  readonly state: string
  readonly found: number
  readonly done: number
  readonly files: number
  readonly headsRead: number
  readonly headsUnread: number
  readonly subAgentHeads: number
  readonly elapsedMs: number
  readonly error: string
}

/** Where this file sits: `\\wsl.localhost\<distro>\<repo>\scripts\app-check-m1\files.ts`. */
function wslPlace(): WslPlace {
  const here = fileURLToPath(import.meta.url)
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(\\.*)\\scripts\\app-check-m1\\files\.ts$/i.exec(here)
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`This check must run from the WSL share; it is at ${here}`)
  }
  const distro = match[1]
  const repo = match[2].replace(/\\/g, '/')
  const home = wsl(distro, repo, 'printf %s "$HOME"').trim()
  if (!home.startsWith('/')) throw new Error(`WSL gave no home folder for ${distro}: ${JSON.stringify(home)}`)
  return { distro, repo, home }
}

const INTEROP_ATTEMPTS = 4

/** wsl.exe writes its own messages in UTF-16; drop the NULs so they read as text. */
function readable(text: string): string {
  return text.replace(/\0/g, '').trim()
}

/**
 * Runs `script` in a login shell inside the distro. Under load, WSL can fail to start
 * (`UtilAcceptVsock`, "failed to respond", exit 4294967295); like `apps/runs/scripts/win.py`,
 * this tries up to four times.
 */
function wsl(distro: string, cwd: string, script: string, timeoutMs = 60_000): string {
  let last = ''
  for (let attempt = 1; attempt <= INTEROP_ATTEMPTS; attempt += 1) {
    const result = spawnSync('wsl.exe', ['-d', distro, '--cd', cwd, '--', 'bash', '-lc', script], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    })
    if (result.error !== undefined) throw result.error
    if (result.status === 0) return result.stdout
    last = readable(result.stderr || result.stdout).slice(-600)
    const interop = result.status === 4294967295 || result.status === -1 || /UtilAcceptVsock|failed to respond/i.test(last)
    if (!interop) break
  }
  throw new Error(`wsl.exe failed: ${last}`)
}

function rootsOf(place: WslPlace): Readonly<Record<Runner, string>> {
  const base = `\\\\wsl.localhost\\${place.distro}${place.home.replace(/\//g, '\\')}`
  return {
    claude_code: `${base}\\.claude\\projects`,
    codex: `${base}\\.codex\\sessions`,
    agy: `${base}\\.gemini\\antigravity-cli`,
  }
}

const REPORT_LINE = /^(claude_code|codex|agy): log_files=(\d+), heads_read=(\d+), heads_unread=(\d+)/

/** `pnpm --filter scratch-report start` inside WSL, on its default folders: the same three. */
function scratchReport(place: WslPlace): Readonly<Record<Runner, Counts>> {
  const out = wsl(
    place.distro,
    place.repo,
    // A login shell finds the system Node first, which cannot strip types; use the one pnpm installed.
    'PATH="$HOME/.local/share/pnpm/bin:$HOME/.npm-global/bin:$PATH"; pnpm --filter scratch-report start',
    300_000,
  )
  const found: Partial<Record<Runner, Counts>> = {}
  for (const line of out.split('\n')) {
    const m = REPORT_LINE.exec(line.trim())
    if (m === null) continue
    const runner = RUNNERS.find((r) => r === m[1])
    if (runner === undefined) continue
    found[runner] = { files: Number(m[2]), headsRead: Number(m[3]), headsUnread: Number(m[4]) }
  }
  const { claude_code, codex, agy } = found
  if (claude_code === undefined || codex === undefined || agy === undefined) {
    throw new Error(`The scratch report printed no line for every runner:\n${out.trim().slice(-800)}`)
  }
  return { claude_code, codex, agy }
}

/**
 * Calls a Tauri command in the webview and returns its error text, or null if it succeeded.
 * The page code is a string: this tsconfig has no DOM types, and the page is not Node.
 */
async function refusalOf(ctx: CheckContext, command: string, args: Record<string, unknown>): Promise<string | null> {
  const script = `(async () => {
    const ipc = window.__TAURI_INTERNALS__
    if (ipc === undefined) return { error: 'no Tauri IPC in this page' }
    try {
      const result = await ipc.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
      // An opened file is a resource id; close it so the probe leaves nothing open.
      if (typeof result === 'number') await ipc.invoke('plugin:resources|close', { rid: result })
      return { error: null }
    } catch (thrown) {
      return { error: typeof thrown === 'string' ? thrown : thrown instanceof Error ? thrown.message : JSON.stringify(thrown) }
    }
  })()`
  const answer: unknown = await ctx.page.evaluate(script)
  if (typeof answer !== 'object' || answer === null || !('error' in answer)) throw new Error(`The page answered ${JSON.stringify(answer)}`)
  const { error } = answer
  if (error === null) return null
  return typeof error === 'string' ? error : JSON.stringify(error)
}

interface Probe {
  readonly label: string
  readonly command: 'plugin:fs|stat' | 'plugin:fs|read_dir' | 'plugin:fs|open'
  readonly path: string
}

function argsOf(probe: Probe): Record<string, unknown> {
  return probe.command === 'plugin:fs|open' ? { path: probe.path, options: { read: true } } : { path: probe.path }
}

/** Each probe must be refused by the scope, and the adapter must read the refusal as permission-denied. */
async function expectRefused(ctx: CheckContext, probes: readonly Probe[]): Promise<void> {
  for (const probe of probes) {
    const refusal = await refusalOf(ctx, probe.command, argsOf(probe))
    if (refusal === null) throw new Error(`${probe.label}: ${probe.command} succeeded; it should be refused`)
    const reason = reasonOfPluginError(refusal)
    if (reason !== 'permission-denied' || !isScopeRefusal(refusal)) {
      throw new Error(`${probe.label}: ${probe.command} failed as ${reason}, not a scope refusal: ${refusal.slice(0, 200)}`)
    }
    ctx.info(`refused: ${probe.label}`, `${probe.command.replace('plugin:fs|', '')} -> FileAccessError('${reason}')`)
  }
}

const ROWS_SCRIPT = `[...document.querySelectorAll('[data-testid="source-heads"]')].map((el) => ({ ...el.dataset }))`

async function readRows(ctx: CheckContext): Promise<readonly Row[]> {
  const raw: unknown = await ctx.page.evaluate(ROWS_SCRIPT)
  if (!Array.isArray(raw)) throw new Error(`The page answered ${JSON.stringify(raw)}`)
  return raw.map((item: unknown) => {
    const field = (name: string): string => {
      const value: unknown = typeof item === 'object' && item !== null ? Reflect.get(item, name) : undefined
      return typeof value === 'string' ? value : ''
    }
    const n = (name: string): number => Number(field(name)) || 0
    return {
      runner: field('runner'),
      state: field('state'),
      found: n('found'),
      done: n('done'),
      files: n('files'),
      headsRead: n('headsRead'),
      headsUnread: n('headsUnread'),
      subAgentHeads: n('subAgentHeads'),
      elapsedMs: n('elapsedMs'),
      error: field('error'),
    }
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function show(c: Counts): string {
  return `files=${String(c.files)} heads_read=${String(c.headsRead)} heads_unread=${String(c.headsUnread)}`
}

function same(a: Counts, b: Counts): boolean {
  return a.files === b.files && a.headsRead === b.headsRead && a.headsUnread === b.headsUnread
}

function between(app: Counts, before: Counts, after: Counts): boolean {
  const within = (x: number, a: number, b: number): boolean => x >= Math.min(a, b) && x <= Math.max(a, b)
  return (
    within(app.files, before.files, after.files) &&
    within(app.headsRead, before.headsRead, after.headsRead) &&
    within(app.headsUnread, before.headsUnread, after.headsUnread)
  )
}

export default defineCheck({
  description:
    'Read the heads of every file in the three WSL sources through agent-logs/tauri, match the scratch report, and refuse reads outside them.',
  async run(ctx) {
    const { page } = ctx

    const place = await ctx.step('find the WSL sources', () => Promise.resolve(wslPlace()))
    const roots = rootsOf(place)
    ctx.info('distro', place.distro)
    ctx.info('sources', RUNNERS.map((r) => `~/${{ claude_code: '.claude/projects', codex: '.codex/sessions', agy: '.gemini/antigravity-cli' }[r]}`).join(', '))

    await ctx.step('shell is up with no source folder', async () => {
      // The readout is on the readouts route, not the Sources screen.
      await page.evaluate("window.location.hash = '#/readouts'")
      await page.getByTestId('sources-readout').waitFor()
      const count = await page.getByTestId('sources-readout').getAttribute('data-count')
      if (count !== '0') throw new Error(`The app starts with ${String(count)} source folders; expected none before any is added`)
    })

    await ctx.step('reads are refused before a folder is added', () =>
      expectRefused(ctx, [
        { label: 'Claude folder before adding', command: 'plugin:fs|read_dir', path: roots.claude_code },
        { label: 'Codex folder before adding', command: 'plugin:fs|stat', path: roots.codex },
      ]),
    )

    const before = await ctx.step('scratch report before the app reads', () => Promise.resolve(scratchReport(place)))
    for (const r of RUNNERS) ctx.info(`scratch report (before) ${r}`, show(before[r]))

    const addedAt = Date.now()
    await ctx.step('add the three folders while the app runs', async () => {
      for (const runner of RUNNERS) {
        const refusal = await refusalOf(ctx, 'add_source_folder', { path: roots[runner], runner })
        if (refusal !== null) throw new Error(`add_source_folder refused the ${runner} folder: ${refusal}`)
      }
    })

    const rows = await ctx.step('the app reads every head through agent-logs/tauri', async () => {
      let lastProgress = ''
      let lastChange = Date.now()
      for (;;) {
        const current = await readRows(ctx)
        const failed = current.find((row) => row.state === 'error')
        if (failed !== undefined) throw new Error(`The ${failed.runner} folder could not be read: ${failed.error}`)
        if (current.length === RUNNERS.length && current.every((row) => row.state === 'done')) return current
        const progress = JSON.stringify(current.map((row) => [row.runner, row.found, row.done]))
        if (progress !== lastProgress) {
          lastProgress = progress
          lastChange = Date.now()
        } else if (Date.now() - lastChange > ctx.timeoutSeconds * 1000) {
          throw new Error(`No progress for ${String(ctx.timeoutSeconds)} s: ${progress}`)
        }
        await sleep(500)
      }
    })
    ctx.timing('heads read, three folders (add to last head)', Date.now() - addedAt)
    for (const row of rows) ctx.timing(`heads read, ${row.runner} (in the app)`, row.elapsedMs)

    const after = await ctx.step('scratch report after the app reads', () => Promise.resolve(scratchReport(place)))

    await ctx.step('counts match the scratch report', () => {
      const problems: string[] = []
      for (const runner of RUNNERS) {
        const row = rows.find((r) => r.runner === runner)
        if (row === undefined) {
          problems.push(`${runner}: no row in the app`)
          continue
        }
        const app: Counts = { files: row.files, headsRead: row.headsRead, headsUnread: row.headsUnread }
        ctx.info(`app ${runner}`, `${show(app)} sub_agent_heads=${String(row.subAgentHeads)}`)
        if (same(app, before[runner]) || same(app, after[runner])) {
          ctx.info(`match ${runner}`, same(app, before[runner]) ? 'equal to the report before' : 'equal to the report after')
        } else if (between(app, before[runner], after[runner])) {
          ctx.info(`match ${runner}`, `between the two reports; the logs changed during the check (after: ${show(after[runner])})`)
        } else {
          problems.push(`${runner}: app ${show(app)}; scratch report before ${show(before[runner])}, after ${show(after[runner])}`)
        }
      }
      if (problems.length > 0) throw new Error(problems.join('; '))
      return Promise.resolve()
    })

    await ctx.step('reads outside the source folders are refused', () => {
      const base = `\\\\wsl.localhost\\${place.distro}`
      const home = `${base}${place.home.replace(/\//g, '\\')}`
      return expectRefused(ctx, [
        { label: 'the folder above a source', command: 'plugin:fs|read_dir', path: `${home}\\.claude` },
        { label: 'a WSL system file', command: 'plugin:fs|open', path: `${base}\\etc\\hostname` },
        { label: 'a Windows system file', command: 'plugin:fs|stat', path: 'C:\\Windows\\win.ini' },
        // Shares a prefix with a source, so a scope that matched by prefix would let it through.
        { label: 'a sibling named like a source', command: 'plugin:fs|stat', path: `${roots.claude_code}-other\\x.jsonl` },
        // The plugin refuses `..` before its scope check; listed so that refusal stays in place.
        { label: 'a path that climbs with ..', command: 'plugin:fs|stat', path: `${roots.claude_code}\\..\\settings.json` },
      ])
    })

    await ctx.step('a missing file inside a source is missing, not refused', async () => {
      const refusal = await refusalOf(ctx, 'plugin:fs|stat', { path: `${roots.codex}\\no-such-rollout.jsonl` })
      if (refusal === null) throw new Error('stat of a missing file succeeded')
      const reason = reasonOfPluginError(refusal)
      if (reason !== 'not-found') throw new Error(`stat of a missing file inside a source failed as ${reason}: ${refusal.slice(0, 200)}`)
      ctx.info('missing file inside a source', `stat -> ${reason} (the adapter returns null)`)
    })

    await ctx.step('opening a folder inside a source fails the way the adapter expects', async () => {
      // Windows will not open a folder; the adapter sees "Access is denied", stats, and says not-a-file.
      const refusal = await refusalOf(ctx, 'plugin:fs|open', { path: roots.codex, options: { read: true } })
      if (refusal === null) throw new Error('open of a folder succeeded; the adapter would read it as a file')
      const reason = reasonOfPluginError(refusal)
      if (reason !== 'permission-denied' || isScopeRefusal(refusal)) {
        throw new Error(`open of a folder failed as ${reason}: ${refusal.slice(0, 200)}`)
      }
      ctx.info('folder inside a source', 'open -> Access is denied, then stat -> FileAccessError(\'not-a-file\')')
    })

    await ctx.step('screenshot', async () => {
      await ctx.screenshot('files')
    })
  },
})
