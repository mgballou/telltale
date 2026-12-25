// Writes the three made-up delivery goals as log files, for the built app to read:
//
//   node scripts/app-check-m2/delivery-corpus.ts --out <folder> [--fixed]
//
// `<folder>/claude` and `<folder>/codex` are the two folders to add on Sources. Without `--fixed`
// it holds a change a review refused, and one with no usage in its log. `--fixed` adds the
// correction and the run that tried it: write it over the first and rescan to see the answer
// change. Build `agent-logs` first (`pnpm --filter agent-logs build`). Write outside the repo.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { CORRECTED, REFUSED, UNKNOWN } from '../../apps/runs/test/delivery-fixtures.ts'

const { values } = parseArgs({ options: { out: { type: 'string' }, fixed: { type: 'boolean', default: false } } })
if (values.out === undefined) {
  console.error('usage: node scripts/app-check-m2/delivery-corpus.ts --out <folder> [--fixed]')
  process.exit(2)
}
const out = resolve(values.out)
const logs = [...REFUSED.logs, ...UNKNOWN.logs, ...(values.fixed ? CORRECTED.logs : [])]
for (const runner of ['claude', 'codex']) mkdirSync(join(out, runner), { recursive: true })
for (const log of logs) {
  const path = join(out, log.runner, log.path)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, log.text)
}
console.log(`${String(logs.length)} runs`)
