import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(resolve(APP_ROOT, path), 'utf8')

interface BundleShape {
  readonly bundle?: {
    readonly active?: boolean
    readonly targets?: unknown
    readonly windows?: {
      readonly webviewInstallMode?: { readonly type?: string }
      readonly nsis?: { readonly installMode?: string }
    }
  }
}

describe('the Windows installer', () => {
  const { bundle } = JSON.parse(read('src-tauri/tauri.conf.json')) as BundleShape

  it('is an NSIS setup file that installs for one user, so Windows asks for no admin rights', () => {
    expect(bundle?.active).toBe(true)
    expect(bundle?.targets).toEqual(['nsis'])
    expect(bundle?.windows?.nsis?.installMode).toBe('currentUser')
  })

  it('gets WebView2 with the small download helper', () => {
    expect(bundle?.windows?.webviewInstallMode?.type).toBe('downloadBootstrapper')
  })

  it('is built by one pinned Tauri CLI', () => {
    const pkg = JSON.parse(read('package.json')) as { devDependencies: Record<string, string> }
    expect(pkg.devDependencies['@tauri-apps/cli']).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

describe('the webview', () => {
  const { app } = JSON.parse(read('src-tauri/tauri.conf.json')) as { app: { windows: { additionalBrowserArgs?: string }[] } }
  const args = app.windows[0]?.additionalBrowserArgs?.split(' ') ?? []

  it('makes no requests of its own: no Edge configuration fetch, component update or proxy discovery', () => {
    expect(args).toContain('--disable-component-update')
    expect(args).toContain('--disable-background-networking')
    expect(args).toContain('--no-proxy-server')
  })

  it('keeps the switches the webview library sets when none are given', () => {
    expect(args).toContain('--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection')
    expect(args).toContain('--autoplay-policy=no-user-gesture-required')
  })
})

describe('the Mac app', () => {
  interface MacShape {
    readonly bundle?: { readonly targets?: unknown; readonly icon?: readonly string[] }
    readonly plugins?: { readonly fs?: { readonly requireLiteralLeadingDot?: boolean } }
  }
  const mac = JSON.parse(read('src-tauri/tauri.macos.conf.json')) as MacShape

  it('comes in a .dmg with its own icon', () => {
    expect(mac.bundle?.targets).toEqual(['app', 'dmg'])
    expect(mac.bundle?.icon).toContain('icons/icon.icns')
  })

  it('may read the dot folders inside a source, where Antigravity keeps its transcripts', () => {
    expect(mac.plugins?.fs?.requireLiteralLeadingDot).toBe(false)
  })
})

describe.each([['Windows', 'installer.yml'], ['Mac', 'mac.yml']])('the %s build workflow', (_system, file) => {
  const workflow = (): string => read(`../../.github/workflows/${file}`)

  it('starts by hand only', () => {
    const triggers = /^on:\n((?:[ \t]+.*\n|\n)+)/m.exec(workflow())?.[1] ?? ''
    expect(triggers.trim()).toBe('workflow_dispatch:')
  })

  it('keeps its file as a build result, on a GitHub runner, and publishes no release', () => {
    const text = workflow()
    expect(text).toMatch(/actions\/upload-artifact@v4/)
    expect(text).toMatch(/contents: read/)
    expect(text).not.toMatch(/self-hosted/)
    expect(text).not.toMatch(/contents: write|action-gh-release|create-release|gh release|tagName|releaseId/)
  })
})
