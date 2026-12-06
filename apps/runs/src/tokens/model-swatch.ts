// Which model swatch a model family wears. Color on a galaxy dot means the
// run's primary model and nothing else; the rail and the day strip use the same
// map. Families come from `modelFamilyOf`, which strips a date or Gemini effort suffix first.
//
// Gemini, `gpt-oss-*` and anything unknown wear `--rx-model-other` until Gemini gets its
// own swatches.

export type ModelSwatch = 'opus' | 'sonnet' | 'haiku' | 'luna' | 'sol' | 'other'

// Typed as `--rx-*` rather than importing `TokenName`, so `app-check rail` can load this file under Node.
/** The CSS custom property of each swatch. */
export const SWATCH_TOKEN: Readonly<Record<ModelSwatch, `--rx-${string}`>> = {
  opus: '--rx-model-opus',
  sonnet: '--rx-model-sonnet',
  haiku: '--rx-model-haiku',
  luna: '--rx-model-luna',
  sol: '--rx-model-sol',
  other: '--rx-model-other',
}

/** The `-luna` and `-sol` lines, `gpt-6-luna` and `gpt-6.1-sol`, with later releases of each (`gpt-6.2-sol`). */
const LUNA_LINE = /^gpt-[\d.]+-luna(-|$)/
const SOL_LINE = /^gpt-[\d.]+-sol(-|$)/

/**
 * The model swatches, by these patterns and nothing wider:
 * - `claude-opus-*`, `claude-sonnet-*` and `claude-haiku-*` by name;
 * - coral (`sol`): an OpenAI model with `-mini` or `-nano` in it (`*-mini*`, `*-nano*`,
 *   `o4-mini*`), and the `-sol` line;
 * - amber (`luna`): `gpt-5*`, `o3*` and `gpt-codex*`, and the `-luna` line;
 * - gray (`other`): Gemini, `gpt-oss-*`, and any other model, `gpt-4o` and `o1` among them.
 */
export function modelSwatchOf(family: string): ModelSwatch {
  const f = family.toLowerCase()
  if (f.startsWith('claude-opus')) return 'opus'
  if (f.startsWith('claude-sonnet')) return 'sonnet'
  if (f.startsWith('claude-haiku')) return 'haiku'
  if (f.startsWith('gpt-oss') || f.startsWith('gemini')) return 'other'
  if (!/^(gpt-|o\d|codex)/.test(f)) return 'other'
  if (/-(mini|nano)/.test(f) || SOL_LINE.test(f)) return 'sol'
  if (f.startsWith('gpt-5') || f.startsWith('o3') || f.startsWith('gpt-codex') || LUNA_LINE.test(f)) return 'luna'
  return 'other'
}
