// The root `prepare` script: points core.hooksPath at the folder it is given
// (`node scripts/pre-push/install-hooks.mjs .githooks`), run from the repo root.
//
// It does nothing, and exits 0, when the folder is not the top of its own git checkout:
// a copy with no .git (a ZIP download) must still install, and a copy inside another
// repository must not change that repository's hooks.

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

const folder = process.argv[2]
if (!folder) {
  process.stderr.write('install-hooks: name the hooks folder, such as .githooks\n')
  process.exit(1)
}

const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
const here = realpathSync(process.cwd())
if (top.status !== 0 || realpathSync(top.stdout.trim()) !== here) {
  process.stderr.write(`install-hooks: ${here} is not the top of a git checkout; hooks not installed\n`)
  process.exit(0)
}

const set = spawnSync('git', ['config', 'core.hooksPath', folder], { stdio: 'inherit' })
process.exit(set.status ?? 1)
