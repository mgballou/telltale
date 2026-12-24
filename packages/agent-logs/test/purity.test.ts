import { readFileSync, readdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

/**
 * The core runs in a Tauri webview, so it may not reach for Node.
 *
 * Lifted from `orrery/packages/deciding/test/purity.test.ts` (3490109).
 * Three changes:
 *
 * - The core is every `.ts` file under `src/` except `src/node/`, which is the
 *   Node adapter and may use `node:*`. It bundles both the browser entry points
 *   (`src/index.ts`, `src/tauri/index.ts`) and every individual core file.
 * - Orrery let its core import one workspace package. This core imports
 *   only relative paths, and never one into `src/node/`. A browser-safe package
 *   such as Zod joins `PACKAGES_ALLOWED` by name.
 * - Two cases prove the gate can fail: a bundle that imports `node:fs`, and one
 *   that pulls in the Node adapter (including `src/node/index.ts`), are both refused.
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const NODE_ADAPTER = join(SRC, 'node')

const sourceFiles = (dir: string): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [join(dir, e.name)]
        : [],
  )

const inAdapter = (file: string): boolean => file.startsWith(NODE_ADAPTER + sep)

const CORE = sourceFiles(SRC).filter((f) => !inAdapter(f))
const ADAPTER = sourceFiles(NODE_ADAPTER)
const BODIES = CORE.map((f) => ({ file: relative(SRC, f), path: f, text: readFileSync(f, 'utf8') }))

/** `import … from 'x'`, `export … from 'x'`, `import 'x'` and `import('x')`, in either quote. */
const IMPORTED = [
  /(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

const importsIn = (text: string): readonly string[] =>
  IMPORTED.flatMap((re) => [...text.matchAll(re)].map((m) => m[1] ?? ''))

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])

const PACKAGES_ALLOWED: ReadonlySet<string> = new Set(['zod', '@noble/hashes/sha2.js', '@noble/hashes/utils.js'])

const isRelative = (spec: string): boolean => spec.startsWith('./') || spec.startsWith('../')

const bundleForBrowser = (entryPoints: readonly string[]) =>
  build({
    entryPoints: [...entryPoints],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    outdir: 'bundle',
    write: false,
    logLevel: 'silent',
  })

const bundleSnippet = (contents: string) =>
  build({
    stdin: { contents, resolveDir: SRC, loader: 'ts', sourcefile: 'snippet.ts' },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })

describe('the core has source to check', () => {
  it('found the core files and left the Node adapter out', () => {
    const names = BODIES.map((b) => b.file)
    expect(names).toEqual(expect.arrayContaining(['errors.ts', 'pricing.ts', 'primitives.ts']))
    expect(names.some((n) => n.startsWith(`node${sep}`))).toBe(false)
  })

  it('found the Node adapter, so leaving it out means something', () => {
    expect(ADAPTER.length).toBeGreaterThan(0)
  })

  it('reads every kind of import line', () => {
    const text = [
      "import { a } from './a.js'",
      'import type { B } from "./b.js"',
      "export * from './c.js'",
      "import 'node:fs'",
      "const d = await import('node:path')",
    ].join('\n')
    expect(importsIn(text)).toEqual(
      expect.arrayContaining(['./a.js', './b.js', './c.js', 'node:fs', 'node:path']),
    )
  })
})

describe('no node built-in reaches the core', () => {
  it('imports none of them anywhere', () => {
    const offenders = BODIES.flatMap(({ file, text }) =>
      importsIn(text)
        .filter((spec) => BUILTINS.has(spec) || spec.startsWith('node:'))
        .map((spec) => `${file}: ${spec}`),
    )
    expect(offenders).toEqual([])
  })
})

describe('the core imports only itself', () => {
  it('imports no package that is not on the list', () => {
    const offenders = BODIES.flatMap(({ file, text }) =>
      importsIn(text)
        .filter((spec) => !isRelative(spec) && !PACKAGES_ALLOWED.has(spec))
        .map((spec) => `${file}: ${spec}`),
    )
    expect(offenders).toEqual([])
  })

  it('never imports the Node adapter', () => {
    const offenders = BODIES.flatMap(({ file, path, text }) =>
      importsIn(text)
        .filter((spec) => isRelative(spec) && inAdapter(resolve(dirname(path), spec)))
        .map((spec) => `${file}: ${spec}`),
    )
    expect(offenders).toEqual([])
  })
})

describe('the core reads no clock and no random source', () => {
  it('never calls Date.now', () => {
    const offenders = BODIES.filter(({ text }) => /\bDate\s*\.\s*now\s*\(/.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })

  it('never constructs a Date with no argument', () => {
    const offenders = BODIES.filter(({ text }) => /\bnew\s+Date\s*\(\s*\)/.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })

  it('never calls Math.random', () => {
    const offenders = BODIES.filter(({ text }) => /\bMath\s*\.\s*random\s*\(/.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })

  it('never reads process', () => {
    const offenders = BODIES.filter(({ text }) => /\bprocess\s*\./.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })
})

describe('the core bundles for a browser', () => {
  it('builds every core file with no node built-in in its dependency graph', async () => {
    const result = await bundleForBrowser(CORE)
    expect(result.errors).toEqual([])
    expect(result.outputFiles).toHaveLength(CORE.length)
  })

  it('produces a bundle', async () => {
    const result = await bundleForBrowser(CORE)
    const bytes = result.outputFiles.reduce((n, f) => n + f.contents.length, 0)
    expect(bytes).toBeGreaterThan(1000)
  })

  it('bundles the root and tauri entry points for a browser', async () => {
    const entries = [join(SRC, 'index.ts'), join(SRC, 'tauri', 'index.ts')]
    const result = await bundleForBrowser(entries)
    expect(result.errors).toEqual([])
    expect(result.outputFiles).toHaveLength(2)
  })
})

describe('agent-logs/tauri carries no Tauri dependency', () => {
  const TAURI = join(SRC, 'tauri')
  const tauriFiles = BODIES.filter(({ path }) => path.startsWith(TAURI + sep))

  it('has the adapter files to check', () => {
    expect(tauriFiles.map((b) => b.file)).toEqual(
      expect.arrayContaining([join('tauri', 'file-access.ts'), join('tauri', 'index.ts')]),
    )
  })

  it('imports no @tauri-apps package; the caller passes the plugin in', () => {
    const offenders = tauriFiles.flatMap(({ file, text }) =>
      importsIn(text)
        .filter((spec) => spec.startsWith('@tauri-apps'))
        .map((spec) => `${file}: ${spec}`),
    )
    expect(offenders).toEqual([])
  })

  it('bundles for a browser with no @tauri-apps reference and no external import', async () => {
    const result = await build({
      entryPoints: [join(TAURI, 'index.ts')],
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
      logLevel: 'silent',
      metafile: true,
    })
    expect(result.errors).toEqual([])
    const text = result.outputFiles.map((f) => f.text).join('\n')
    expect(text).toContain('tauriFileAccess')
    expect(text).not.toContain('@tauri-apps')
    const imports = Object.values(result.metafile.outputs).flatMap((o) => o.imports)
    expect(imports.filter((i) => i.external)).toEqual([])
  })

  it('would refuse an adapter that imported the plugin itself', async () => {
    await expect(
      bundleSnippet("export { stat } from '@tauri-apps/plugin-fs'"),
    ).rejects.toThrow(/@tauri-apps\/plugin-fs/)
  })
})

describe('the bundle check can fail', () => {
  it('refuses a file that imports node:fs', async () => {
    await expect(
      bundleSnippet("import { readFileSync } from 'node:fs'\nexport const r = readFileSync"),
    ).rejects.toThrow(/node:fs/)
  })

  it('refuses a file that pulls in the Node adapter', async () => {
    const adapter = ADAPTER[0] ?? ''
    const spec = `./${relative(SRC, adapter).split(sep).join('/').replace(/\.ts$/, '.js')}`
    await expect(bundleSnippet(`export * from '${spec}'`)).rejects.toThrow(/node:/)
  })

  it('refuses the node entry point in a browser bundle', async () => {
    await expect(bundleSnippet("export * from './node/index.js'")).rejects.toThrow(/node:/)
  })
})
