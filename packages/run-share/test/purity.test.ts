import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

/** The app runs this package in a webview, so it may not reach for Node, a clock or chance. */

const SRC = resolve(import.meta.dirname, '../src')
const FILES = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .map((name) => ({ name, text: readFileSync(join(SRC, name), 'utf8') }))

const bundle = (contents: string) =>
  build({
    stdin: { contents, resolveDir: SRC, loader: 'ts' }, bundle: true, platform: 'browser', format: 'esm', write: false, logLevel: 'silent',
  })

describe('run-share is pure', () => {
  it('bundles for a browser', async () => {
    expect((await bundle("export * from './index.js'")).errors).toEqual([])
  })

  it('bundles the page for a browser', async () => {
    expect((await bundle("export * from './page/index.js'")).errors).toEqual([])
  })

  it('would refuse a Node built-in', async () => {
    await expect(bundle("export * from './index.js'\nexport { readFileSync } from 'node:fs'")).rejects.toThrow(/node:fs/)
  })

  it('reads no clock, no random source and no process', () => {
    expect(FILES.length).toBeGreaterThan(4)
    const impure = /\bDate\s*\.\s*now\b|\bnew\s+Date\s*\(\s*\)|\bMath\s*\.\s*random\b|\bprocess\s*\./
    expect(FILES.filter(({ text }) => impure.test(text)).map(({ name }) => name)).toEqual([])
  })
})
