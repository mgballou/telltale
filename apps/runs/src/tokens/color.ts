// Color math for checking the palettes: sRGB hex to OKLCH (Björn Ottosson's OKLab, 2020), and the
// contrast between two colors.
// OKLCH hue is perceptual, so a hue gap here is closer to what the eye sees than an HSL gap.

export interface Oklch {
  /** Lightness, 0 to 1. */
  readonly l: number
  /** Chroma; under ACHROMATIC_CHROMA a color reads as gray and its hue means nothing. */
  readonly c: number
  /** Hue angle in degrees, 0 to 360. */
  readonly h: number
}

/** Below this chroma a color is a neutral gray: it has no hue to share. */
export const ACHROMATIC_CHROMA = 0.04

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i

function toLinear(channel: number): number {
  const c = channel / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/** Linear red, green and blue of a `#RRGGBB` color. Throws on anything else. */
function linearOf(hex: string): readonly [number, number, number] {
  const m = HEX.exec(hex)
  if (m === null) throw new Error(`Not a #RRGGBB color: ${hex}`)
  const channel = (part: string | undefined) => toLinear(Number.parseInt(part ?? '0', 16))
  return [channel(m[1]), channel(m[2]), channel(m[3])]
}

/** The WCAG 2 contrast ratio of two `#RRGGBB` colors, 1 to 21. Body text needs 4.5. */
export function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [r, g, blue] = linearOf(hex)
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue
  }
  const [x, y] = [luminance(a), luminance(b)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** OKLCH of a `#RRGGBB` color. Throws on anything else. */
export function hexToOklch(hex: string): Oklch {
  const [r, g, b] = linearOf(hex)

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const mm = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  const L = 0.2104542553 * l + 0.793617785 * mm - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * mm + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * mm - 0.808675766 * s

  const c = Math.hypot(A, B)
  const h = ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360
  return { l: L, c, h }
}

/** The smaller angle between two hues, 0 to 180 degrees. */
export function hueGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 360
  return d > 180 ? 360 - d : d
}

export function isAchromatic(color: Oklch): boolean {
  return color.c < ACHROMATIC_CHROMA
}
