import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { isRecord, PACKAGE_NAME } from '../src/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function readManifest(): {
  readonly name: string
  readonly exports: Readonly<Record<string, unknown>>
} {
  const raw: unknown = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  if (!isRecord(raw)) {
    throw new Error('package.json must be an object')
  }
  const name = raw['name']
  const exportsMap = raw['exports']
  if (typeof name !== 'string' || !isRecord(exportsMap)) {
    throw new Error('package.json missing name or exports')
  }
  return { name, exports: exportsMap }
}

describe('package exports and identity', () => {
  it('keeps PACKAGE_NAME aligned with package.json name', () => {
    const manifest = readManifest()
    expect(PACKAGE_NAME).toBe(manifest.name)
    expect(Object.keys(manifest.exports)).toEqual(['./package.json', '.', './node', './tauri'])
  })

  it('resolves the public entry points and rejects deep imports', async () => {
    expect(() => import.meta.resolve(PACKAGE_NAME)).not.toThrow()
    expect(() => import.meta.resolve(`${PACKAGE_NAME}/node`)).not.toThrow()
    expect(() => import.meta.resolve(`${PACKAGE_NAME}/tauri`)).not.toThrow()
    expect(() => import.meta.resolve(`${PACKAGE_NAME}/package.json`)).not.toThrow()
    expect(() => import.meta.resolve(`${PACKAGE_NAME}/src/head.js`)).toThrow(
      /not defined by "exports"|ERR_PACKAGE_PATH_NOT_EXPORTED/i,
    )
    await expect(import(`${PACKAGE_NAME}/src/head.js`)).rejects.toThrow()
  })
})
