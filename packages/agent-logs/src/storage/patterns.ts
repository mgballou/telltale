/**
 * Never-copy patterns, checked against a log file's path and each folder its session names.
 *
 * A pattern is a substring; `*` stands for any run of characters and `?` for one. Matching
 * ignores case and reads `\` as `/`. Both lean the same way: a pattern that matches too much
 * costs a copy, and one that misses puts a file where it was never to go.
 */

const folded = (text: string): string => text.replaceAll('\\', '/').toLowerCase()

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function expressionOf(pattern: string): RegExp {
  // Split keeps the wildcards as parts of their own.
  const parts = folded(pattern).split(/([*?])/)
  return new RegExp(parts.map((part) => (part === '*' ? '[^]*' : part === '?' ? '[^]' : escaped(part))).join(''))
}

/**
 * True when any of `patterns` matches the text given. A pattern is trimmed, and a blank one
 * matches nothing here: `checkExcludePatterns` refuses it before it is saved.
 */
export function neverCopyMatcher(patterns: readonly string[]): (text: string) => boolean {
  const expressions = patterns.map((p) => p.trim()).filter((p) => p !== '').map(expressionOf)
  return (text) => {
    const subject = folded(text)
    return expressions.some((e) => e.test(subject))
  }
}

export type CheckedPatterns =
  | { readonly ok: true; readonly patterns: readonly string[] }
  /** `index`: the blank pattern, which would match every file. */
  | { readonly ok: false; readonly index: number }

/** The patterns to save: trimmed, without repeats; a blank one is refused. */
export function checkExcludePatterns(patterns: readonly string[]): CheckedPatterns {
  const trimmed = patterns.map((p) => p.trim())
  const blank = trimmed.indexOf('')
  return blank === -1 ? { ok: true, patterns: [...new Set(trimmed)] } : { ok: false, index: blank }
}
