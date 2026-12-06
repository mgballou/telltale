import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
})
