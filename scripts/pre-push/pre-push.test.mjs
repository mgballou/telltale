import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { failureLines } from './failed-tests.mjs'
import { builtPath, FULL_CHECK, plan, pushedBranches, workspacePackages } from './pre-push.mjs'

const PACKAGES = [
  { dir: 'packages/agent-logs', name: 'agent-logs', hasTests: true },
  { dir: 'apps/runs', name: 'runs', hasTests: true },
  { dir: 'scratch/report', name: 'scratch-report', hasTests: false },
  { dir: 'scripts/app-check', name: 'app-check', hasTests: true },
]
// Stand-ins for this repo's tests: what each imports does not matter here, only what its
// text says about the files it reads.
const TESTS = [
  { path: 'apps/runs/test/app-name.test.ts', text: "readFileSync(resolve(APP_ROOT, '../..', 'README.md'))" },
  { path: 'apps/runs/test/primitives.test.tsx', text: 'for (const file of readdirSync(PRIMITIVES))' },
  {
    path: 'apps/runs/test/reader.test.ts',
    text: "const FIXTURES = resolve(HERE, '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs')\nreadFileSync(x)",
  },
  { path: 'packages/agent-logs/test/purity.test.ts', text: "readdirSync(join(ROOT, 'src')) // fixtures/runs" },
  { path: 'packages/agent-logs/test/pricing.test.ts', text: "import { priceOf } from '../src/pricing.js'" },
]
const changed = (...paths) => paths.map((p) => (typeof p === 'string' ? { status: 'M', path: p } : p))
const planFor = (...paths) => plan(changed(...paths), PACKAGES, TESTS)

test('a core source file reaches its own tests, the app through its build, and the tests that read files', () => {
  const got = planFor('packages/agent-logs/src/pricing.ts')
  assert.equal(got.full, null)
  assert.deepEqual(got.related, [
    'apps/runs/test/reader.test.ts',
    'packages/agent-logs/dist/pricing.js',
    'packages/agent-logs/src/pricing.ts',
    'packages/agent-logs/test/purity.test.ts',
  ])
  assert.deepEqual(got.suites, [])
  assert.equal(got.rust, false)
})

test('builtPath maps the sources of built packages only', () => {
  assert.equal(builtPath('packages/agent-logs/src/node/index.ts'), 'packages/agent-logs/dist/node/index.js')
  assert.equal(builtPath('packages/run-share/src/page/run.ts'), 'packages/run-share/dist/page/run.js')
  assert.equal(builtPath('packages/agent-logs/src/types.d.ts'), null)
  assert.equal(builtPath('packages/agent-logs/test/pricing.test.ts'), null)
  assert.equal(builtPath('apps/runs/src/main.tsx'), null)
})

test('an app source or test file goes to vitest related as it is', () => {
  const got = planFor('apps/runs/src/river/model.ts', 'apps/runs/test/river-model.test.ts')
  assert.deepEqual(got.related, [
    'apps/runs/src/river/model.ts',
    'apps/runs/test/app-name.test.ts',
    'apps/runs/test/primitives.test.tsx',
    'apps/runs/test/reader.test.ts',
    'apps/runs/test/river-model.test.ts',
  ])
})

test('a test that lists a folder runs when a new file lands in it', () => {
  // The primitives test reads every file in its folder and imports none of them.
  assert.ok(planFor('apps/runs/src/components/primitives/chip.tsx').related.includes('apps/runs/test/primitives.test.tsx'))
})

test('an app change does not run core tests that only say "runs"', () => {
  assert.ok(!planFor('apps/runs/src/a.ts').related.includes('packages/agent-logs/test/purity.test.ts'))
})

test('a file the import graph cannot follow runs the full check', () => {
  for (const path of [
    'package.json',
    'apps/runs/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'packages/agent-logs/tsconfig.build.json',
    'apps/runs/vitest.config.ts',
    'apps/runs/vite.config.ts',
    '.githooks/pre-push',
    'scripts/pre-push/pre-push.mjs',
  ]) {
    assert.match(planFor('apps/runs/src/a.ts', path).full ?? '', /cannot follow/, path)
  }
})

test('a fixture or stylesheet runs its package suite, and a package with no tests runs none', () => {
  const got = planFor('packages/agent-logs/fixtures/codex/a.jsonl', 'apps/runs/src/tokens.css', 'scratch/report/notes.txt')
  assert.deepEqual(got.suites, ['apps/runs', 'packages/agent-logs'])
})

test('a core fixture also runs the app tests that read the core by path', () => {
  const got = planFor('packages/agent-logs/fixtures/runs/claude/a.jsonl')
  assert.deepEqual(got.suites, ['packages/agent-logs'])
  assert.deepEqual(got.related, ['apps/runs/test/reader.test.ts', 'packages/agent-logs/test/purity.test.ts'])
})

test('an app test that reads core fixtures through nodeFileAccess runs on a fixture change', () => {
  const heads = {
    path: 'apps/runs/test/heads.test.ts',
    text: "const HEAD = resolve(HERE, '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'head')\nnodeFileAccess()",
  }
  const got = plan(changed('packages/agent-logs/fixtures/head/codex/a.jsonl'), PACKAGES, [heads])
  assert.deepEqual(got.related, ['apps/runs/test/heads.test.ts'])
})

test('a package with no tests runs none', () => {
  const got = planFor('scratch/report/notes.txt')
  assert.deepEqual(got.suites, [])
  assert.deepEqual(got.related, [])
})

test('a deleted module runs its package suite; deleted code outside a package runs everything', () => {
  assert.deepEqual(planFor({ status: 'D', path: 'apps/runs/src/old.tsx' }).suites, ['apps/runs'])
  assert.match(planFor({ status: 'D', path: 'scripts/app-check-m2/old.ts' }).full ?? '', /deleted outside a package/)
})

test('a root file runs the tests that name it, and nothing when none does', () => {
  assert.deepEqual(planFor('README.md').related, ['apps/runs/test/app-name.test.ts'])
  assert.deepEqual(planFor({ status: 'D', path: 'README.md' }).related, ['apps/runs/test/app-name.test.ts'])
  const got = planFor('LICENSE', 'docs/assets/index.png', '.github/workflows/check.yml')
  assert.deepEqual(got.related, [])
  assert.deepEqual(got.suites, [])
  assert.deepEqual(got.notes, ['.github/workflows/check.yml runs only on GitHub'])
})

test('the Tauri crate runs the Rust checks; its config also runs the app suite', () => {
  const rustOnly = planFor('apps/runs/src-tauri/src/lib.rs', 'apps/runs/src-tauri/Cargo.lock')
  assert.equal(rustOnly.rust, true)
  assert.deepEqual(rustOnly.suites, [])
  assert.deepEqual(rustOnly.related, [])
  const conf = planFor('apps/runs/src-tauri/tauri.conf.json')
  assert.equal(conf.rust, true)
  assert.deepEqual(conf.suites, ['apps/runs'])
  const full = planFor('apps/runs/src-tauri/src/lib.rs', 'package.json')
  assert.equal(full.rust, true)
  assert.ok(full.full)
})

test('pushedBranches keeps branch pushes and drops deletions and tags', () => {
  const sha = 'a'.repeat(40)
  const zero = '0'.repeat(40)
  const stdin = [
    `refs/heads/x ${sha} refs/heads/x ${zero}`,
    `(delete) ${zero} refs/heads/gone ${sha}`,
    `refs/tags/v1 ${sha} refs/tags/v1 ${zero}`,
    '',
  ].join('\n')
  assert.deepEqual(pushedBranches(stdin), [{ localSha: sha, remoteRef: 'refs/heads/x' }])
})

test('workspacePackages reads this repo', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const got = workspacePackages(root)
  const byDir = Object.fromEntries(got.map((p) => [p.dir, p]))
  assert.deepEqual(byDir['packages/agent-logs'], { dir: 'packages/agent-logs', name: 'agent-logs', hasTests: true })
  assert.equal(byDir['apps/runs']?.hasTests, true)
  assert.equal(byDir['scripts/app-check']?.hasTests, true)
  assert.equal(byDir['scratch/report']?.hasTests, false)
})

// --- what a failed push says ---

const HERE = dirname(fileURLToPath(import.meta.url))

test('the full check runs the same parts as `pnpm check`', () => {
  const { scripts } = JSON.parse(readFileSync(join(HERE, '..', '..', 'package.json'), 'utf8'))
  assert.equal(FULL_CHECK.map((s) => `pnpm ${s.args.join(' ')}`).join(' && '), scripts.check)
})

/** Runs one hook step around `body`, a script, and returns what a push tool would get. */
const stepOver = (body, options) =>
  spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runStep } from ${JSON.stringify(join(HERE, 'pre-push.mjs'))}
       process.exitCode = runStep('tests', process.execPath, ['-e', ${JSON.stringify(body)}], ${JSON.stringify(options)}) ? 0 : 1`,
    ],
    { encoding: 'utf8' },
  )

test('a failed test step ends stderr with the names it recorded', () => {
  const got = stepOver(
    `console.log('long output'); require('fs').appendFileSync(process.env.TELLTALE_FAILED_TESTS, 'a.test.ts > breaks: boom\\n'); process.exit(1)`,
    { vitest: true },
  )
  assert.equal(got.status, 1)
  assert.equal(got.stdout, 'long output\n')
  assert.match(got.stderr, /1 failed:\npre-push:   a\.test\.ts > breaks: boom\npre-push: Fix it/)
})

test('a step that is not Vitest sends all its output to stderr', () => {
  const got = stepOver(`console.log('src/a.ts: a type error'); process.exit(2)`, {})
  assert.equal(got.status, 1)
  assert.equal(got.stdout, '')
  assert.match(got.stderr, /a type error/)
})

test('every package with tests has a Vitest config that names its failed tests', () => {
  const root = join(HERE, '..', '..')
  const tested = workspacePackages(root).filter((p) => p.hasTests)
  assert.ok(tested.length >= 3)
  for (const { dir } of tested) {
    const config = readFileSync(join(root, dir, 'vitest.config.ts'), 'utf8')
    assert.match(config, /plugins: \[[^\]]*namesFailedTests\(\)/, `${dir}/vitest.config.ts`)
  }
})

test('failureLines names a failed test, a failed hook, a file that did not load and a stray error', () => {
  const module = (file, { errors = [], suites = [], tests = [] }) => ({
    moduleId: join(HERE, '..', '..', file),
    errors: () => errors,
    children: { allSuites: () => suites, allTests: () => tests },
  })
  const got = failureLines(
    [
      module('a.test.ts', {
        suites: [{ fullName: 'group', errors: () => [{ message: 'beforeAll broke' }] }],
        tests: [{ fullName: 'group > breaks', result: () => ({ errors: [{ message: 'boom\ndiff' }] }) }],
      }),
      module('b.test.ts', { errors: [{ message: 'cannot import' }] }),
    ],
    [{ message: 'unhandled' }],
  )
  assert.deepEqual(got, [
    'a.test.ts > group: beforeAll broke',
    'a.test.ts > group > breaks: boom',
    'b.test.ts: cannot import',
    'outside any test: unhandled',
  ])
})

// --- install-hooks.mjs, the prepare script ---

const INSTALL = join(dirname(fileURLToPath(import.meta.url)), 'install-hooks.mjs')
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, env: cleanEnv, encoding: 'utf8' })
const hooksPathIn = (cwd) => run('git', ['config', '--local', '--get', 'core.hooksPath'], cwd).stdout.trim()

test('install-hooks sets core.hooksPath at the top of a checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'install-hooks-'))
  try {
    run('git', ['init', '-q'], dir)
    assert.equal(run('node', [INSTALL, '.githooks'], dir).status, 0)
    assert.equal(hooksPathIn(dir), '.githooks')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('install-hooks exits 0 and changes nothing outside a checkout or inside another repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'install-hooks-'))
  try {
    const bare = join(dir, 'copy')
    mkdirSync(bare)
    const alone = run('node', [INSTALL, '.githooks'], bare)
    // A temp folder inside some other checkout would also pass: the script must not fail.
    assert.equal(alone.status, 0, alone.stderr)

    const outer = join(dir, 'outer')
    const inner = join(outer, 'vendor', 'copy')
    mkdirSync(inner, { recursive: true })
    run('git', ['init', '-q'], outer)
    const nested = run('node', [INSTALL, '.githooks'], inner)
    assert.equal(nested.status, 0, nested.stderr)
    assert.match(nested.stderr, /not the top of a git checkout/)
    assert.equal(hooksPathIn(outer), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
