import { readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { preProcessFile } from 'typescript'
import { describe, expect, it } from 'vitest'

import { APP_NAME } from '../src/app-name'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

interface TauriConfigShape {
  readonly productName?: string
  readonly app?: {
    readonly windows?: readonly {
      readonly title?: string
    }[]
  }
}

describe('APP_NAME', () => {
  it('matches productName and window title in tauri.conf.json and index.html', () => {
    const rawConf = readFileSync(resolve(APP_ROOT, 'src-tauri/tauri.conf.json'), 'utf8')
    const parsedConf = JSON.parse(rawConf) as TauriConfigShape
    const indexHtml = readFileSync(resolve(APP_ROOT, 'index.html'), 'utf8')
    const titleMatch = /<title>([^<]+)<\/title>/.exec(indexHtml)

    expect(parsedConf.productName).toBe(APP_NAME)
    expect(parsedConf.app?.windows?.[0]?.title).toBe(APP_NAME)
    expect(titleMatch?.[1]).toBe(APP_NAME)
  })

  it('README describes the Record timeline and 17m 57s idle gap accurately', () => {
    const readme = readFileSync(resolve(APP_ROOT, '../..', 'README.md'), 'utf8')
    expect(readme).not.toMatch(/time\s+line/i)
    expect(readme).not.toMatch(/17-minute/i)
    expect(readme).toMatch(/timeline/i)
    expect(readme).toContain('17m 57s')
  })
})

it('matches the app package and desktop versions', () => {
  const manifest = JSON.parse(readFileSync(resolve(APP_ROOT, 'package.json'), 'utf8')) as { version: string }
  const desktop = JSON.parse(readFileSync(resolve(APP_ROOT, 'src-tauri/tauri.conf.json'), 'utf8')) as { version: string }
  expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/)
  expect(desktop.version).toBe(manifest.version)
})

function* scriptsUnder(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['node_modules', 'dist', 'target'].includes(entry.name)) continue
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) yield* scriptsUnder(path)
    else if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name)) yield path
  }
}

it('imports the reader by package name throughout the app', () => {
  const readerRoot = resolve(APP_ROOT, '../../packages/agent-logs')
  const violations: string[] = []
  for (const path of scriptsUnder(APP_ROOT)) {
    const imports = preProcessFile(readFileSync(path, 'utf8'), true, true).importedFiles
    for (const { fileName } of imports) {
      if (!/^\.\.?[/\\]/.test(fileName)) continue
      const target = relative(readerRoot, resolve(dirname(path), fileName))
      if (target !== '..' && !target.startsWith(`..${sep}`) && !isAbsolute(target)) {
        violations.push(`${relative(APP_ROOT, path)}: ${fileName}`)
      }
    }
  }
  expect(violations).toEqual([])
})
