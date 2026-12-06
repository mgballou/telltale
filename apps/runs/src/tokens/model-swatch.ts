// Which model swatch a model family wears. Color on a galaxy dot means the
// run's primary model and nothing else; the rail and the day strip use the same
// map. Families come from `modelFamilyOf`, which strips a date or Gemini effort suffix first.
//
// Gemini, `gpt-oss-*` and anything unknown wear `--rx-model-other` until Gemini gets its
// own swatches.

import type { TokenName } from './tokens'

export type ModelSwatch = 'opus' | 'sonnet' | 'haiku' | 'luna' | 'sol' | 'other'

/** The CSS custom property of each swatch. */
export const SWATCH_TOKEN: Readonly<Record<ModelSwatch, TokenName>> = {
  opus: '--rx-model-opus',
  sonnet: '--rx-model-sonnet',
  haiku: '--rx-model-haiku',
  luna: '--rx-model-luna',
  sol: '--rx-model-sol',
  other: '--rx-model-other',
}

/**
 * `claude-opus-*`, `claude-sonnet-*` and `claude-haiku-*` by name; mini, nano and
 * the fictional `-sol` models are coral; the other GPT, `o3` and Codex models are amber.
 */
export function modelSwatchOf(family: string): ModelSwatch {
  const f = family.toLowerCase()
  if (f.startsWith('claude-opus')) return 'opus'
  if (f.startsWith('claude-sonnet')) return 'sonnet'
  if (f.startsWith('claude-haiku')) return 'haiku'
  if (f.startsWith('gpt-oss')) return 'other'
  const openai = f.startsWith('gpt-') || f.startsWith('o3') || f.startsWith('o4') || f.startsWith('codex')
  if (!openai) return 'other'
  if (/-(mini|nano|sol)(\b|-|$)/.test(f)) return 'sol'
  if (f.startsWith('o4')) return 'other'
  return 'luna'
}
