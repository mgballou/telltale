/** Markup that escapes what is put in it. */

export interface Markup {
  readonly markup: string
}

type Part = string | number | Markup | readonly (Markup | null)[] | null

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

const escaped = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c)

function written(part: Part): string {
  if (part === null) return ''
  if (typeof part === 'string') return escaped(part)
  if (typeof part === 'number') return String(part)
  return 'markup' in part ? part.markup : part.map((p) => p?.markup ?? '').join('')
}

/** `` html`<p>${text}</p>` ``: text is escaped, and other markup goes in as it is. */
export const html = (strings: TemplateStringsArray, ...parts: readonly Part[]): Markup => ({
  markup: strings.reduce((all, string, i) => all + written(parts[i - 1] ?? null) + string),
})
