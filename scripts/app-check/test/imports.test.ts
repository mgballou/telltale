import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const SCRIPTS = fileURLToPath(new URL('../../', import.meta.url))
const FOLDERS = ['app-check/checks', 'app-check-m1', 'app-check-m2']

/** A value import's specifier. `import type` is erased before Node resolves anything. */
const VALUE_IMPORT = /^import\s+(?!type\s)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm

describe('modules a check loads under Windows Node', () => {
  it('import only node: modules and relative paths', () => {
    // Windows Node cannot follow the Linux links pnpm puts in node_modules.
    const bare = FOLDERS.flatMap((folder) => readdirSync(join(SCRIPTS, folder))
      .filter((name) => name.endsWith('.ts'))
      .flatMap((name) => {
        const file = join(SCRIPTS, folder, name)
        return [...readFileSync(file, 'utf8').matchAll(VALUE_IMPORT)]
          .map((match) => match[1] ?? '')
          .filter((from) => !from.startsWith('node:') && !from.startsWith('.'))
          .map((from) => `${relative(SCRIPTS, file)}: ${from}`)
      }))
    expect(bare).toEqual([])
  })
})
