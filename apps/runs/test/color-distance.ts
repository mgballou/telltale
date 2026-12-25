// How far apart two sRGB colors look, for tests that must fail when two swatches read as one.
// CIEDE2000 (Sharma, Wu and Dalal, 2005): under about 2 is one color to most eyes. Plain Lab
// distance overstates the gap between two saturated greens, so it is not enough here.

type Lab = readonly [number, number, number]

const RAD = Math.PI / 180
const linear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const curve = (t: number): number => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116)

/** The channels of `#RRGGBB` or `rgb(r, g, b)`, 0 to 255. */
function channelsOf(color: string): readonly number[] {
  const channels = color.startsWith('#')
    ? [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16))
    : (/^rgb\((\d+), (\d+), (\d+)\)$/.exec(color)?.slice(1).map(Number) ?? [])
  if (channels.length !== 3) throw new Error(`Not a plain color: ${color}`)
  return channels
}

/** `color` painted over `under` at `alpha`, as a canvas does. */
export function blend(color: string, under: string, alpha: number): string {
  const below = channelsOf(under)
  return `rgb(${channelsOf(color).map((c, i) => Math.round(c * alpha + (below[i] ?? 0) * (1 - alpha))).join(', ')})`
}

/** A color in Lab, under D65. */
export function labOf(color: string): Lab {
  const [r = 0, g = 0, b = 0] = channelsOf(color).map((c) => linear(c / 255))
  const x = curve((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047)
  const y = curve(0.2126729 * r + 0.7151522 * g + 0.072175 * b)
  const z = curve((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883)
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}

export function deltaE2000([l1, a1, b1]: Lab, [l2, a2, b2]: Lab): number {
  const chroma = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2
  const g = 0.5 * (1 - Math.sqrt(chroma ** 7 / (chroma ** 7 + 25 ** 7)))
  const [p1, p2] = [a1 * (1 + g), a2 * (1 + g)]
  const [c1, c2] = [Math.hypot(p1, b1), Math.hypot(p2, b2)]
  const [h1, h2] = [(Math.atan2(b1, p1) / RAD + 360) % 360, (Math.atan2(b2, p2) / RAD + 360) % 360]
  const turn = ((h2 - h1 + 540) % 360) - 180
  const c = (c1 + c2) / 2
  const h = h1 + turn / 2
  const l = ((l1 + l2) / 2 - 50) ** 2
  const t = 1 - 0.17 * Math.cos((h - 30) * RAD) + 0.24 * Math.cos(2 * h * RAD)
    + 0.32 * Math.cos((3 * h + 6) * RAD) - 0.2 * Math.cos((4 * h - 63) * RAD)
  const dl = (l2 - l1) / (1 + (0.015 * l) / Math.sqrt(20 + l))
  const dc = (c2 - c1) / (1 + 0.045 * c)
  const dh = (2 * Math.sqrt(c1 * c2) * Math.sin((turn / 2) * RAD)) / (1 + 0.015 * c * t)
  const around = (h + 360) % 360
  const rt = -2 * Math.sqrt(c ** 7 / (c ** 7 + 25 ** 7)) * Math.sin(60 * Math.exp(-(((around - 275) / 25) ** 2)) * RAD)
  return Math.sqrt(dl ** 2 + dc ** 2 + dh ** 2 + rt * dc * dh)
}

export const apart = (a: string, b: string): number => deltaE2000(labOf(a), labOf(b))
