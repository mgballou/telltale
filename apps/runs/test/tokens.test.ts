import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { contrastRatio, hexToOklch, hueGap, isAchromatic } from '../src/tokens/color'
import { ALL_TOKENS, MODEL_PALETTE, TOOL_PALETTE, tokenValue } from '../src/tokens/tokens'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function read(path: string): string {
  return readFileSync(resolve(APP_ROOT, path), 'utf8')
}

/** Every `--rx-*: value;` declaration in a CSS file, in order. */
function declarations(css: string): [string, string][] {
  const out: [string, string][] = []
  for (const m of css.matchAll(/(--rx-[\w-]+)\s*:\s*([^;]+);/g)) {
    out.push([m[1] ?? '', (m[2] ?? '').trim()])
  }
  return out
}

/**
 * The smallest OKLCH hue gap allowed between any model swatch and any tool swatch.
 * The palettes use Tailwind's named hues; the closest pair (claude-haiku mint and Edit green)
 * sits 11.5° apart. A new swatch closer than this to the other palette would read as the same color.
 */
const MIN_HUE_GAP_DEGREES = 10

describe('tokens.css', () => {
  const css = read('src/tokens/tokens.css')
  const declared = declarations(css)

  it('declares every tokens.ts token once, with the same value', () => {
    const names = declared.map(([name]) => name)
    expect(new Set(names).size).toBe(names.length)
    expect(Object.fromEntries(declared)).toEqual(Object.fromEntries(ALL_TOKENS.map((t) => [t.name, t.value])))
  })

  it('covers every token group', () => {
    for (const name of [
      '--rx-bg-bar',
      '--rx-focus-ring',
      '--rx-model-opus',
      '--rx-model-other',
      '--rx-tool-read',
      '--rx-tool-other',
      '--rx-wait',
      '--rx-diff-del-bg',
      '--rx-font-sans',
      '--rx-font-mono',
      '--rx-text-hero-kpi-size',
      '--rx-text-micro-weight',
      '--rx-topbar-h',
      '--rx-border-width',
      '--rx-snap-ms',
      '--rx-motion-policy',
    ]) {
      expect(declared.some(([n]) => n === name), name).toBe(true)
    }
  })

  it('uses no shadow, blur or gradient', () => {
    for (const path of ['src/tokens/tokens.css', 'src/styles/tokens.css', 'src/routes/type-sheet.css']) {
      const text = read(path).replace(/\/\*[\s\S]*?\*\//g, '')
      expect(text, path).not.toMatch(/box-shadow\s*:\s*(?!none)/)
      expect(text, path).not.toMatch(/backdrop-filter|blur\(|gradient\(/)
    }
  })

  it('is the Tailwind entry’s source, with the shadcn bridge', () => {
    const entry = read('src/styles/tokens.css')
    expect(entry).toContain('@import "../tokens/tokens.css";')
    for (const bridge of ['--background: var(--rx-bg-bar)', '--card: var(--rx-bg-panel)', '--border: var(--rx-border)']) {
      expect(entry).toContain(bridge)
    }
    expect(entry).toContain('--color-model-opus: var(--rx-model-opus)')
    expect(entry).toContain('--color-tool-read: var(--rx-tool-read)')
    expect(entry).toContain('--text-h1: var(--rx-text-h1-size)')
  })
})

describe('the model and tool palettes', () => {
  const models = MODEL_PALETTE.tokens.map((t) => ({ ...t, oklch: hexToOklch(t.value) }))
  const tools = TOOL_PALETTE.tokens.map((t) => ({ ...t, oklch: hexToOklch(t.value) }))

  it('have five model swatches and five tool colors, plus one neutral gray each', () => {
    expect(models.filter((m) => !isAchromatic(m.oklch))).toHaveLength(5)
    expect(tools.filter((t) => !isAchromatic(t.oklch))).toHaveLength(5)
    expect(models.filter((m) => isAchromatic(m.oklch)).map((m) => m.name)).toEqual(['--rx-model-other'])
    expect(tools.filter((t) => isAchromatic(t.oklch)).map((t) => t.name)).toEqual(['--rx-tool-other'])
  })

  it('share no hue: every model swatch is at least 10° of OKLCH hue from every tool color', () => {
    const gaps: { pair: string; gap: number }[] = []
    for (const m of models) {
      if (isAchromatic(m.oklch)) continue
      for (const t of tools) {
        if (isAchromatic(t.oklch)) continue
        expect(m.value.toLowerCase(), `${m.name} and ${t.name} are the same color`).not.toBe(t.value.toLowerCase())
        gaps.push({ pair: `${m.name} / ${t.name}`, gap: hueGap(m.oklch.h, t.oklch.h) })
      }
    }
    const tooClose = gaps.filter((g) => g.gap < MIN_HUE_GAP_DEGREES)
    expect(tooClose).toEqual([])
    const closest = gaps.reduce((a, b) => (b.gap < a.gap ? b : a))
    expect(closest.pair).toBe('--rx-model-haiku / --rx-tool-edit')
    expect(closest.gap).toBeCloseTo(11.5, 1)
  })

  it('keep their own hues apart within each palette', () => {
    for (const palette of [models, tools]) {
      const chromatic = palette.filter((p) => !isAchromatic(p.oklch))
      for (const [i, a] of chromatic.entries()) {
        for (const b of chromatic.slice(i + 1)) {
          expect(hueGap(a.oklch.h, b.oklch.h), `${a.name} / ${b.name}`).toBeGreaterThanOrEqual(25)
        }
      }
    }
  })
})

describe('text contrast', () => {
  /** Each color the app writes text in, and each surface it writes on. */
  const TEXT = ['--rx-fg', '--rx-fg-dim', '--rx-good', '--rx-bad', '--rx-warn', '--rx-wait'] as const
  const GROUND = ['--rx-bg-bar', '--rx-bg-field', '--rx-bg-panel', '--rx-bg-hover', '--rx-bg-input'] as const

  it('is at least 4.5:1 for every text color on every surface', () => {
    const low = TEXT.flatMap((text) => GROUND.map((ground) => ({ pair: `${text} on ${ground}`, ratio: Number(contrastRatio(tokenValue(text), tokenValue(ground)).toFixed(2)) }))).filter(({ ratio }) => ratio < 4.5)
    expect(low).toEqual([])
  })

  it('keeps the muted gray, which is too dark to read, off text that is not switched off', () => {
    const files = readdirSync(resolve(APP_ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'))
    const uses = files.flatMap((f) => read(`src/${f}`).split('\n').filter((line) => line.includes('text-rx-muted') && !line.includes('disabled')).map(() => f.replaceAll('\\', '/')))
    // The record page's loading dashes, which hold a place and give no figure.
    expect(uses.sort()).toEqual(['components/RecordHeader.tsx', 'components/StatCell.tsx'])
  })

  it('measures the reference pairs', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5)
    expect(contrastRatio('#777777', '#FFFFFF')).toBeCloseTo(4.48, 2)
  })
})

describe('hexToOklch', () => {
  it('matches reference OKLCH values', () => {
    const white = hexToOklch('#FFFFFF')
    expect(white.l).toBeCloseTo(1, 3)
    expect(white.c).toBeLessThan(1e-4)
    const red = hexToOklch('#FF0000')
    expect(red.l).toBeCloseTo(0.628, 3)
    expect(red.c).toBeCloseTo(0.2577, 3)
    expect(red.h).toBeCloseTo(29.23, 1)
  })

  it('measures hue gaps across 0°', () => {
    expect(hueGap(355, 5)).toBe(10)
    expect(hueGap(10, 200)).toBe(170)
  })

  it('rejects anything but #RRGGBB', () => {
    expect(() => hexToOklch('rgba(0, 0, 0, 1)')).toThrow()
  })
})

describe('bundled fonts', () => {
  const fontsCss = read('src/fonts/fonts.css')

  it('point only at files beside them, never the network', () => {
    const urls = [...fontsCss.matchAll(/url\(([^)]+)\)/g)].map((m) => (m[1] ?? '').replace(/['"]/g, ''))
    expect(urls).toHaveLength(4)
    for (const url of urls) {
      expect(url).toMatch(/^\.\/[\w.-]+\.woff2$/)
      expect(existsSync(resolve(APP_ROOT, 'src/fonts', url)), url).toBe(true)
    }
  })

  it('name the families the token stacks ask for', () => {
    expect(fontsCss).toContain("font-family: 'Inter'")
    expect(fontsCss).toContain("font-family: 'JetBrains Mono'")
  })

  it('keep their SIL Open Font License texts beside them', () => {
    for (const file of ['Inter-OFL.txt', 'JetBrainsMono-OFL.txt']) {
      expect(read(`src/fonts/${file}`)).toContain('SIL Open Font License')
    }
  })
})
