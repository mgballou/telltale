// Bundles the WSL reader (`wsl-reader/main.ts`) and everything it imports into one file,
// `dist-wsl-reader/wsl-reader.mjs`. Rust embeds that file in the app
// (`src-tauri/src/wsl_reader.rs`), so build this before any cargo build or check.

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const app = join(dirname(fileURLToPath(import.meta.url)), '..')
const outfile = join(app, 'dist-wsl-reader', 'wsl-reader.mjs')
mkdirSync(dirname(outfile), { recursive: true })
const result = await build({
  entryPoints: [join(app, 'wsl-reader', 'main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
})
const bytes = result.metafile.outputs[Object.keys(result.metafile.outputs)[0]].bytes
console.log(`wsl-reader.mjs: ${String(bytes)} bytes`)
