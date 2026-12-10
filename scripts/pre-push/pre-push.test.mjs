import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { builtPath, plan, pushedBranches, workspacePackages } from './pre-push.mjs'

const PACKAGES = [
  { dir: 'packages/agent-logs', name: 'agent-logs', hasTests: true },
  { dir: 'apps/runs', name: 'runs', hasTests: true },
  { dir: 'scratch/report', name: 'scratch-report', hasTests: false },
  { dir: 'scripts/app-check', name: 'app-check', hasTests: true },
]
const NAMES = { 'README.md': ['apps/runs/test/app-name.test.ts'] }
const naming = (name) => NAMES[name] ?? []
const changed = (...paths) => paths.map((p) => (typeof p === 'string' ? { status: 'M', path: p } : p))
const planFor = (...paths) => plan(changed(...paths), PACKAGES, naming)

test('a core source file reaches its own tests and, through its build, the app', () => {
  const got = planFor('packages/agent-logs/src/pricing.ts')
  assert.equal(got.full, null)
  assert.deepEqual(got.related, ['packages/agent-logs/dist/pricing.js', 'packages/agent-logs/src/pricing.ts'])
  assert.deepEqual(got.suites, [])
  assert.equal(got.rust, false)
})

test('builtPath maps core sources only', () => {
  assert.equal(builtPath('packages/agent-logs/src/node/index.ts'), 'packages/agent-logs/dist/node/index.js')
  assert.equal(builtPath('packages/agent-logs/src/types.d.ts'), null)
  assert.equal(builtPath('packages/agent-logs/test/pricing.test.ts'), null)
  assert.equal(builtPath('apps/runs/src/main.tsx'), null)
})

test('an app source or test file goes to vitest related as it is', () => {
  const got = planFor('apps/runs/src/river/model.ts', 'apps/runs/test/river-model.test.ts')
  assert.deepEqual(got.related, ['apps/runs/src/river/model.ts', 'apps/runs/test/river-model.test.ts'])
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
  const got = planFor('packages/agent-logs/test/fixtures/codex/a.jsonl', 'apps/runs/src/tokens.css', 'scratch/report/notes.txt')
  assert.deepEqual(got.suites, ['apps/runs', 'packages/agent-logs'])
  assert.deepEqual(got.related, [])
})

test('a deleted module runs its package suite; deleted code outside a package runs everything', () => {
  assert.deepEqual(planFor({ status: 'D', path: 'apps/runs/src/old.tsx' }).suites, ['apps/runs'])
  assert.match(planFor({ status: 'D', path: 'scripts/app-check-m2/old.ts' }).full ?? '', /deleted outside a package/)
})

test('a root file runs the tests that name it, and nothing when none does', () => {
  assert.deepEqual(planFor('README.md').related, ['apps/runs/test/app-name.test.ts'])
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
