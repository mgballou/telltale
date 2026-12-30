// The pre-push check. `.githooks/pre-push` runs it with Git's ref lines on stdin.
//
// It checks what the pushed branch changed, not the whole repo:
//   1. lint and type checks on the whole repo (`pnpm check:static`), which are fast;
//   2. the delta: every file the pushed commits changed since `git merge-base origin/main`;
//   3. only the tests that delta reaches: `vitest related` in each package with tests,
//      plus every test that reads files by path (it lists a folder or reads a fixture,
//      which no import shows) when its own package, or a package it names, changed;
//   4. the full `pnpm check` when the delta touches what Vitest's import graph cannot
//      follow (a package.json, the lockfile, a tsconfig or Vitest config, this hook);
//   5. the Rust checks when the delta touches the Tauri crate, since hosted CI has no
//      Windows build.
// Hosted CI runs the full suite on every ready pull request.
//
// A failed push ends with the name of each failed test on stderr, and everything but Vitest's
// own output goes there too: `positronic push` reports only a hook's stderr.
//
// An unknown scope runs the full check: no origin/main, or a pushed commit that is not
// HEAD (the tests read the working tree, not the commit). So does a push to main, which
// no pull request check covers. RUNS_PRE_PUSH_FULL=1 asks for the full check.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Files Vitest's import graph cannot follow; a change to one runs the full check. */
const GRAPH_BLIND = [
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^\.npmrc$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)vite(st)?\.config\.[^/]+$/,
  /^\.githooks\//,
  /^scripts\/pre-push\//,
]

/** A test that reads files at run time; the import graph does not show what it reads. */
const READS_FILES = /\b(readdir|readFile|existsSync|statSync|createReadStream|nodeFileAccess|fixtures)/

/** Source Vitest reads through imports. */
const CODE = /\.[cm]?[jt]sx?$/

/** The Tauri crate: checked by `pnpm --filter runs check:rust`, never by Vitest. */
const RUST_DIR = 'apps/runs/src-tauri/'
const RUST_ONLY = /\.rs$|(^|\/)Cargo\.(toml|lock)$/

/**
 * Packages other packages import through their build output. Their tests import
 * `src/`; every other package imports `dist/`, so a changed source file is also given to
 * Vitest as the file it builds to.
 */
const BUILT = ['packages/agent-logs', 'packages/run-share'].map((dir) => ({ dir, src: 'src/', out: 'dist/' }))

/** The built file a source file becomes, or null. */
export function builtPath(path) {
  for (const { dir, src, out } of BUILT) {
    const prefix = `${dir}/${src}`
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    const m = /^(.*)\.(ts|tsx|mts|cts)$/.exec(rest)
    if (!m || rest.endsWith('.d.ts')) return null
    const ext = { ts: 'js', tsx: 'js', mts: 'mjs', cts: 'cjs' }[m[2]]
    return `${dir}/${out}${m[1]}.${ext}`
  }
  return null
}

/**
 * What to run for a list of changed files.
 *
 * changes: [{ status, path }] from `git diff --name-status --no-renames`, paths relative
 *   to the repo root; status `D` means the pushed commit deleted the file.
 * packages: [{ dir, name, hasTests }], the workspace packages.
 * tests: [{ path, text }], every test file of the packages with tests, repo-relative.
 *
 * Returns { full: reason } or { full: null, related, suites, rust, notes }:
 *   related: repo-relative files for `vitest related` in every package with tests;
 *   suites: package dirs whose whole suite runs;
 *   rust: whether the Rust checks run.
 * `rust` is set on a full plan too.
 */
export function plan(changes, packages, tests) {
  const related = new Set()
  const suites = new Set()
  const touched = new Set()
  const notes = []
  let rust = false
  let full = null
  const packageOf = (path) =>
    packages
      .filter((p) => path.startsWith(`${p.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)[0]
  const testsNaming = (fileName) => tests.filter((t) => t.text.includes(fileName)).map((t) => t.path)

  for (const { status, path } of changes) {
    if (path.startsWith(RUST_DIR)) {
      rust = true
      if (RUST_ONLY.test(path)) continue
    }
    if (GRAPH_BLIND.some((re) => re.test(path))) {
      full ??= `${path} changed, and the test graph cannot follow it`
      continue
    }
    const pkg = packageOf(path)
    const deleted = status === 'D'
    if (pkg) touched.add(pkg.dir)
    if (CODE.test(path) && !deleted) {
      related.add(path)
      const built = builtPath(path)
      if (built) related.add(built)
      continue
    }
    if (pkg) {
      // A fixture, a stylesheet, a deleted module: tests read these by path or by
      // listing a folder, so the package's whole suite runs.
      if (pkg.hasTests) suites.add(pkg.dir)
      continue
    }
    if (deleted && CODE.test(path)) {
      full ??= `${path} was deleted outside a package`
      continue
    }
    // A file outside every package (README.md, docs, a workflow): run the tests that
    // name it, since a test that reads a file by path names it. A deletion too: the
    // test that read it now fails.
    const naming = testsNaming(basename(path))
    for (const test of naming) related.add(test)
    if (naming.length === 0 && path.startsWith('.github/')) {
      notes.push(`${path} runs only on GitHub`)
    }
  }
  if (full) return { full, rust }
  // A test that reads files by path runs when its own package changed, or a package
  // whose path it names: `packages/agent-logs` or `'packages', 'agent-logs'` (the app's
  // tests read the core's fixtures that way).
  const names = (t, dir) =>
    t.text.includes(dir) || t.text.includes(dir.split('/').map((s) => `'${s}'`).join(', '))
  for (const t of tests) {
    if (!READS_FILES.test(t.text)) continue
    const own = packageOf(t.path)?.dir
    if ([...touched].some((dir) => dir === own || names(t, dir))) related.add(t.path)
  }
  return { full: null, related: [...related].sort(), suites: [...suites].sort(), rust, notes }
}

// --- Everything below runs Git, pnpm and Vitest. ---

const say = (line) => process.stderr.write(`pre-push: ${line}\n`)

function git(...args) {
  const got = spawnSync('git', args, { encoding: 'utf8' })
  if (got.status !== 0) throw new Error(`git ${args.join(' ')}: ${got.stderr.trim()}`)
  return got.stdout
}

function gitOk(...args) {
  return spawnSync('git', args, { stdio: 'ignore' }).status === 0
}

/**
 * Runs a command with its output shown. A failure ends the output with what failed: the
 * names Vitest recorded (failed-tests.mjs), and stops the push.
 *
 * `vitest` leaves stdout where it is. Its output is long, and the names repeat what matters.
 * Every other command's stdout goes to stderr, where a push tool will show its errors.
 */
export function runStep(what, cmd, args, { vitest = false } = {}) {
  say(what)
  const dir = mkdtempSync(join(tmpdir(), 'pre-push-'))
  const names = join(dir, 'failed-tests')
  try {
    const got = spawnSync(cmd, args, {
      stdio: ['inherit', vitest ? 'inherit' : 2, 'inherit'],
      env: { ...process.env, TELLTALE_FAILED_TESTS: names },
    })
    if (got.status === 0) return true
    say(`${what} failed (${[cmd, ...args.slice(0, 4)].join(' ')}).`)
    const failed = existsSync(names) ? readFileSync(names, 'utf8').split('\n').filter(Boolean) : []
    if (failed.length) {
      say(`${String(failed.length)} failed:`)
      for (const line of failed) say(`  ${line}`)
    } else if (vitest) {
      say('no failed test was recorded; the output above has the error')
    }
    say('Fix it, then push again (git push --no-verify skips this hook).')
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function step(what, cmd, args, options) {
  if (!runStep(what, cmd, args, options)) process.exit(1)
}

/**
 * `pnpm check`, one part at a time, so that only Vitest's output stays on stdout.
 * pre-push.test.mjs keeps these the same as the `check` script in package.json.
 */
export const FULL_CHECK = [
  { args: ['check:static'] },
  { args: ['-r', '--if-present', 'test'], vitest: true },
  { args: ['test:pre-push'] },
]

/** The workspace packages from pnpm-workspace.yaml, with their names and test scripts. */
export function workspacePackages(root) {
  const yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const block = /^packages:\n((?:[ \t]+-.*\n?)+)/m.exec(yaml)
  const globs = block
    ? [...block[1].matchAll(/-\s*['"]?([^'"\n]+?)['"]?\s*$/gm)].map((m) => m[1])
    : []
  const dirs = globs.flatMap((g) => {
    if (!g.endsWith('/*')) return [g]
    const parent = g.slice(0, -2)
    const abs = join(root, parent)
    if (!existsSync(abs)) return []
    return readdirSync(abs, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => `${parent}/${d.name}`)
  })
  return dirs
    .filter((dir) => existsSync(join(root, dir, 'package.json')))
    .map((dir) => {
      const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
      return { dir, name: pkg.name, hasTests: Boolean(pkg.scripts?.test) }
    })
}

/** Every test file under the packages with tests, with its text. */
function testFiles(root, packages) {
  const walk = (dir) =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((d) => {
      if (d.name === 'node_modules' || d.name === 'dist' || d.name.startsWith('.')) return []
      const path = `${dir}/${d.name}`
      if (d.isDirectory()) return walk(path)
      return /\.test\.[cm]?[jt]sx?$/.test(d.name) ? [path] : []
    })
  return packages
    .filter((p) => p.hasTests)
    .flatMap((p) => walk(p.dir))
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))
}

/** The pushed branches from Git's stdin lines: `<local ref> <sha> <remote ref> <sha>`. */
export function pushedBranches(stdin) {
  return stdin
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length === 4)
    .map(([, localSha, remoteRef]) => ({ localSha, remoteRef }))
    .filter((p) => /[^0]/.test(p.localSha) && p.remoteRef.startsWith('refs/heads/'))
}

/** Why the scope is unknown or not wanted, or null when the delta decides. */
function fullReason(pushes) {
  if (process.env.RUNS_PRE_PUSH_FULL === '1') return 'RUNS_PRE_PUSH_FULL=1'
  if (pushes.some((p) => p.remoteRef === 'refs/heads/main')) return 'a push to main'
  const head = git('rev-parse', 'HEAD').trim()
  if (pushes.some((p) => p.localSha !== head)) {
    return 'a pushed commit is not HEAD, and the tests read the working tree'
  }
  if (!gitOk('rev-parse', '--verify', '--quiet', 'origin/main^{commit}')) return 'no origin/main'
  return null
}

function changesOf(pushes) {
  const seen = new Map()
  for (const { localSha } of pushes) {
    const base = git('merge-base', 'origin/main', localSha).trim()
    const out = git('diff', '--name-status', '--no-renames', '-z', base, localSha)
    const parts = out.split('\0').filter(Boolean)
    for (let i = 0; i + 1 < parts.length; i += 2) seen.set(parts[i + 1], parts[i])
  }
  return [...seen].map(([path, status]) => ({ status, path }))
}

function rustStep() {
  step('Rust checks, since the branch changed the Tauri crate', 'pnpm', ['--filter', 'runs', 'check:rust'])
}

function main() {
  const root = git('rev-parse', '--show-toplevel').trim()
  process.chdir(root)
  const pushes = pushedBranches(readFileSync(0, 'utf8'))
  if (pushes.length === 0) return

  if (git('status', '--porcelain').trim()) {
    say('the working tree has uncommitted changes; the checks read them, the push does not carry them')
  }

  let reason = fullReason(pushes)
  let scope = null
  if (!reason) {
    try {
      const packages = workspacePackages(root)
      scope = plan(changesOf(pushes), packages, testFiles(root, packages))
      reason = scope.full
    } catch (err) {
      reason = `the scope could not be read (${err.message})`
    }
  }

  if (reason) {
    for (const { args, vitest } of FULL_CHECK) {
      step(`full check (${reason}): pnpm ${args.join(' ')}`, 'pnpm', args, { vitest })
    }
    if (scope?.rust) rustStep()
    else if (!scope) say('Rust checks not run: the scope is unknown. Run `pnpm --filter runs check:rust` if the branch changed the Tauri crate.')
    return
  }

  step('lint and type checks on the whole repo', 'pnpm', ['check:static'])
  const packages = workspacePackages(root).filter((p) => p.hasTests)
  for (const pkg of packages) {
    if (scope.suites.includes(pkg.dir)) {
      step(`every ${pkg.name} test (the branch changed a file its tests read by path)`, 'pnpm', ['--filter', pkg.name, 'test'], { vitest: true })
    } else if (scope.related.length) {
      const files = scope.related.map((f) => join(root, f))
      step(`${pkg.name} tests the branch reaches`, 'pnpm', ['--filter', pkg.name, 'exec', 'vitest', 'related', '--run', ...files], { vitest: true })
    }
  }
  if (!scope.related.length && !scope.suites.length) say('no changed file reaches a test; Vitest skipped')
  for (const note of scope.notes) say(note)
  if (scope.rust) rustStep()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
