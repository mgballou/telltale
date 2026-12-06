// `host`: the built app's three host commands on your real logs.
//
// 1. `wsl_sources` finds the distro that holds this repo, its home, and the three
//    default roots as `\\wsl.localhost\<distro>\...` paths.
// 2. `agy_summaries` reads agy's database through a temp copy and returns a row for
//    every agy session that has one. The copy time is printed. SQLite's own check of the
//    live database passes afterwards.
// 3. `git_common_dirs` answers every distinct `cwd` in your logs in one call. The check
//    prints how many it asked, answered and failed, the distinct repo roots and the time,
//    and holds each answer and the projects found against the Node host
//    (`host-node.ts`, run inside the distro).
//
// Registered by `scripts/app-check/checks/host.ts`. Runs under Windows Node next to the
// app. It calls the commands over the page's Tauri IPC, as `src/reader/host.ts` does;
// the app has no test hooks, so the TypeScript `AppScanHost` itself is covered by
// `apps/runs/test/host.test.ts`, not here. It prints counts and timings, never a path
// below a root.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import type { CollectReport, FoldReport } from './host-node.ts'

interface WslPlace {
  readonly distro: string
  readonly repo: string
  readonly home: string
}

const INTEROP_ATTEMPTS = 4

/** wsl.exe writes its own messages in UTF-16; drop the NULs so they read as text. */
function readable(text: string): string {
  return text.replace(/\0/g, '').trim()
}

interface Ran {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Starts a program without blocking the event loop, so Playwright keeps hearing the page. */
function run(program: string, args: readonly string[], input: string, timeoutMs: number): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true, timeout: timeoutMs })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (status) => {
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
    child.stdin.end(input)
  })
}

/**
 * Runs `script` in a login shell inside the distro, feeding it `input`. Under load, WSL can
 * fail to start (`UtilAcceptVsock`, "failed to respond", exit 4294967295); like
 * `apps/runs/scripts/win.py`, this tries up to four times.
 */
async function wsl(place: Omit<WslPlace, 'home'>, script: string, input = '', timeoutMs = 120_000): Promise<string> {
  let last = ''
  for (let attempt = 1; attempt <= INTEROP_ATTEMPTS; attempt += 1) {
    const result = await run('wsl.exe', ['-d', place.distro, '--cd', place.repo, '--', 'bash', '-lc', script], input, timeoutMs)
    if (result.status === 0) return result.stdout
    last = readable(result.stderr || result.stdout).slice(-600)
    const interop = result.status === 4294967295 || result.status === -1 || /UtilAcceptVsock|failed to respond/i.test(last)
    if (!interop) break
  }
  throw new Error(`wsl.exe failed: ${last}`)
}

/** Where this file sits: `\\wsl.localhost\<distro>\<repo>\scripts\app-check-m1\host.ts`. */
async function wslPlace(): Promise<WslPlace> {
  const here = fileURLToPath(import.meta.url)
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(\\.*)\\scripts\\app-check-m1\\host\.ts$/i.exec(here)
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`This check must run from the WSL share; it is at ${here}`)
  }
  const distro = match[1]
  const repo = match[2].replace(/\\/g, '/')
  const home = (await wsl({ distro, repo }, 'printf %s "$HOME"')).trim()
  if (!home.startsWith('/')) throw new Error(`WSL gave no home folder for ${distro}: ${JSON.stringify(home)}`)
  return { distro, repo, home }
}

/** The Node that pnpm installed, which strips types; a login shell may find an older one first. */
const NODE_PATH = 'PATH="$HOME/.local/share/pnpm/bin:$HOME/.npm-global/bin:$PATH"'

async function hostNode<T>(place: WslPlace, mode: string, input = ''): Promise<T> {
  const out = await wsl(place, `${NODE_PATH}; node scripts/app-check-m1/host-node.ts ${mode}`, input, 600_000)
  return JSON.parse(out) as T
}

interface Invoked {
  readonly ok: boolean
  readonly value: unknown
  readonly ms: number
}

/**
 * Calls a Tauri command in the webview and times it there, IPC included. The page code is
 * a string: this tsconfig has no DOM types, and the page is not Node.
 */
async function invoke(ctx: CheckContext, command: string, args: Record<string, unknown> = {}): Promise<Invoked> {
  const script = `(async () => {
    const ipc = window.__TAURI_INTERNALS__
    if (ipc === undefined) return { ok: false, value: 'no Tauri IPC in this page', ms: 0 }
    const started = performance.now()
    try {
      const value = await ipc.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
      return { ok: true, value, ms: performance.now() - started }
    } catch (thrown) {
      return { ok: false, value: String(thrown), ms: performance.now() - started }
    }
  })()`
  let answer: unknown
  for (let attempt = 1; ; attempt += 1) {
    try {
      answer = await ctx.page.evaluate(script)
      break
    } catch (thrown) {
      // A page that reloaded under the call; the commands only read, so asking again is safe.
      const lost = thrown instanceof Error && /context was destroyed/i.test(thrown.message)
      if (!lost || attempt >= 3) throw thrown
      await ctx.page.getByTestId('app-name').waitFor()
    }
  }
  if (typeof answer !== 'object' || answer === null) throw new Error(`The page answered ${JSON.stringify(answer)}`)
  const ok: unknown = Reflect.get(answer, 'ok')
  const ms: unknown = Reflect.get(answer, 'ms')
  const value: unknown = Reflect.get(answer, 'value')
  if (ok !== true) throw new Error(`${command} failed: ${String(value).slice(0, 300)}`)
  return { ok: true, value, ms: typeof ms === 'number' ? ms : 0 }
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined

const count = (value: unknown): number => (typeof value === 'number' ? value : Number.NaN)

const ROOT_BELOW_HOME: Readonly<Record<string, string>> = {
  claude_code: '.claude\\projects',
  codex: '.codex\\sessions',
  agy: '.gemini\\antigravity-cli',
}

function shareOf(place: WslPlace): string {
  return `\\\\wsl.localhost\\${place.distro}${place.home.replace(/\//g, '\\')}`
}

const ms = (n: number): string => `${String(Math.round(n))} ms`

export default defineCheck({
  description: 'Fold worktrees, read the agy database and find the WSL sources through the app\'s host commands.',
  async run(ctx) {
    const place = await ctx.step('find the distro that holds this repo', wslPlace)
    await ctx.step('the shell is up', async () => {
      await ctx.page.getByTestId('app-name').waitFor()
    })
    ctx.info('distro', place.distro)
    const share = shareOf(place)

    await ctx.step('wsl_sources finds the distro, its home and the three roots', async () => {
      const reply = await invoke(ctx, 'wsl_sources')
      if (!Array.isArray(reply.value)) throw new Error('wsl_sources sent no list')
      const sources: readonly unknown[] = reply.value
      const mine = sources.find((s) => field(s, 'distro') === place.distro)
      if (mine === undefined) throw new Error(`wsl_sources did not list ${place.distro}`)
      if (field(mine, 'home') !== place.home) throw new Error(`wsl_sources gave another home for ${place.distro}`)
      const roots = field(mine, 'roots')
      if (!Array.isArray(roots) || roots.length !== 3) throw new Error('wsl_sources did not give three roots')
      for (const root of roots as readonly unknown[]) {
        const runner = String(field(root, 'runner'))
        const want = `${share}\\${ROOT_BELOW_HOME[runner] ?? '?'}`
        if (field(root, 'path') !== want) throw new Error(`The ${runner} root is not at ${place.distro}'s ~\\${ROOT_BELOW_HOME[runner] ?? '?'}`)
        if (field(root, 'exists') !== true) throw new Error(`The ${runner} root does not exist`)
        ctx.info(`root ${runner}`, `\\\\wsl.localhost\\${place.distro}\\~\\${ROOT_BELOW_HOME[runner] ?? '?'} (exists)`)
      }
      const running = sources.filter((s) => field(s, 'running') === true).length
      const isDefault = field(mine, 'isDefault') === true ? 'the default' : 'not the default'
      ctx.info('wsl_sources', `${String(sources.length)} distros listed, ${String(running)} running; ${place.distro} is ${isDefault}, home found`)
      ctx.timing('wsl_sources (IPC included)', Math.round(reply.ms))
    })

    const node = await ctx.step('Node host reads the logs inside the distro', () =>
      hostNode<CollectReport>(place, 'collect'),
    )
    ctx.info(
      'logs read by the Node host',
      `Claude Code ${String(node.claude.heads)} heads (${String(node.claude.withCwd)} with cwd), ` +
        `Codex ${String(node.codex.heads)} (${String(node.codex.withCwd)}), agy ${String(node.agy.dbRows)} database rows (${String(node.agy.withCwd)})`,
    )
    ctx.timing('Node host: read heads and database', Math.round(node.readMs))

    await ctx.step('agy_summaries reads a copy of the database', async () => {
      const agyRoot = `${share}\\${ROOT_BELOW_HOME['agy'] ?? ''}`
      const agyRunning = (await wsl(place, "pgrep -c -x 'agy|agentapi' || true")).trim()
      const reply = await invoke(ctx, 'agy_summaries', { root: agyRoot })
      const database = field(reply.value, 'database')
      if (database !== 'read') throw new Error(`agy_summaries says the database is ${String(database)}: ${String(field(reply.value, 'reason'))}`)
      const rows = field(reply.value, 'rows')
      if (!Array.isArray(rows)) throw new Error('agy_summaries sent no rows')
      const ids = new Set((rows as readonly unknown[]).map((r) => field(r, 'conversationId')))
      const missing = node.agy.brainIdsWithRow.filter((id) => !ids.has(id)).length
      ctx.info(
        'agy_summaries',
        `${String(rows.length)} rows (Node read ${String(node.agy.dbRows)}); ${String(node.agy.brainSessions)} agy sessions on disk, ` +
          `${String(node.agy.brainWithRow)} with a database row, ${String(missing)} of those missing from the app's rows; ` +
          `${String(count(field(reply.value, 'skippedRows')))} rows skipped`,
      )
      ctx.info('database copied', `${(count(field(reply.value, 'copiedBytes')) / 1024 / 1024).toFixed(2)} MiB (database and -wal) to a temp folder`)
      ctx.timing('agy_summaries: copy the database', Math.round(count(field(reply.value, 'copyMs'))))
      ctx.timing('agy_summaries: open the copy and read every row', Math.round(count(field(reply.value, 'queryMs'))))
      ctx.timing('agy_summaries (IPC included)', Math.round(reply.ms))
      if (missing > 0) throw new Error(`${String(missing)} agy sessions with a database row are missing from the app's rows`)
      const check = await hostNode<{ readonly quickCheck: string }>(place, 'agy-check')
      ctx.info('live database afterwards', `PRAGMA quick_check = ${check.quickCheck}; agy processes running during the read: ${agyRunning}`)
      if (check.quickCheck !== 'ok') throw new Error(`agy's live database fails quick_check: ${check.quickCheck}`)
    })

    const appDirs = await ctx.step('git_common_dirs answers every cwd in your logs', async () => {
      const source = { kind: 'wsl', distro: place.distro, home: place.home }
      const reply = await invoke(ctx, 'git_common_dirs', { source, cwds: node.cwds })
      const dirs = field(reply.value, 'dirs')
      if (!Array.isArray(dirs) || dirs.length !== node.cwds.length) throw new Error('git_common_dirs did not answer every cwd')
      const answers = (dirs as readonly unknown[]).map((d) => (typeof d === 'string' ? d : null))
      const answered = answers.filter((d) => d !== null).length
      ctx.info(
        'git_common_dirs',
        `${String(node.cwds.length)} cwds asked, ${String(answered)} answered, ${String(node.cwds.length - answered)} failed (not a repository, or gone)`,
      )
      ctx.timing('git_common_dirs: total (IPC included)', Math.round(reply.ms))
      ctx.timing('git_common_dirs: inside the host command', Math.round(count(field(reply.value, 'elapsedMs'))))
      ctx.timing('Node host: git per cwd, 16 at a time', Math.round(node.nodeGitMs))
      const differ = answers.filter((d, i) => d !== (node.nodeDirs[i] ?? null)).length
      ctx.info('answers that differ from the Node host', String(differ))
      if (differ > 0) throw new Error(`${String(differ)} git answers differ from the Node host's`)
      return answers
    })

    await ctx.step('the projects found match the Node host', async () => {
      const folded = await hostNode<FoldReport>(place, 'fold', JSON.stringify({ cwds: node.cwds, dirs: appDirs }))
      const appRoots = new Set(folded.roots)
      const nodeRoots = new Set(node.nodeRoots)
      const onlyApp = [...appRoots].filter((r) => !nodeRoots.has(r)).length
      const onlyNode = [...nodeRoots].filter((r) => !appRoots.has(r)).length
      const fromGit = new Set(folded.roots.filter((_, i) => appDirs[i] !== null)).size
      ctx.info(
        'distinct repo roots',
        `app ${String(appRoots.size)} (${String(fromGit)} from git, the rest by the prefix fallback), Node host ${String(nodeRoots.size)}; ` +
          `${String(onlyApp)} only in the app, ${String(onlyNode)} only in Node`,
      )
      if (onlyApp + onlyNode > 0) throw new Error('The projects found differ from the Node host')
    })
  },
})
