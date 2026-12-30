/**
 * Reads the tool calls written out in a Codex `exec` script, for a log that keeps no record of
 * what the script did.
 *
 * Newer Codex versions give `exec` JavaScript that calls `tools.<name>(...)`. This reads the
 * text and never runs it. An argument counts only when it is a literal: a quoted string, a
 * template with no `${}`, a number, a boolean, `null`, or an array or object of these. Any
 * other value is left out, and the call is marked `whole: false`; nothing here looks up what a
 * variable holds.
 *
 * Pure: no Node built-ins, no clock reads.
 */

type Args = Readonly<Record<string, unknown>>

export interface ScriptCall {
  /** The tool's name, without `tools.`. */
  readonly name: string
  /** The literal arguments. A lone string argument, as `apply_patch` takes, is `{ input }`. */
  readonly args: Args
  /** True when every argument was a literal. */
  readonly whole: boolean
  /** The call as written. */
  readonly text: string
  /**
   * True when the script runs it once if it ends well: it stands outside every block, function
   * and condition, with no `exit`, `throw` or `return` before it. False too when the reader may
   * have misread the text before it.
   */
  readonly certain: boolean
}

export interface Script {
  readonly calls: readonly ScriptCall[]
}

/**
 * How a script opens. Text that opens another way is a shell command, or, when a call can be
 * read in it, a script none of whose calls is `certain`.
 */
const OPENS_LIKE_SCRIPT = /^\s*(?:\/\/|\/\*|(?:const|let|var)\s+[\w$[{]|await\s|text\(|async\s|tools\s*(?:\[|\.\s*\w+\s*\()|[\w$]+\s*=\s*await\s|(?:if|for|while)\s*\([^\n]*\)\s*\{|try\s*\{\s)/

const WORD = /[A-Za-z_$][\w$]*/y
const NUMBER = /-?(?:0[xX][\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w$])/y
const ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0', '\n': '' }
const LEAVES: ReadonlySet<string> = new Set(['exit', 'throw', 'return', 'break', 'continue'])
const DEEPEST = 50

const PATTERN = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y
/** What comes before a `/` that opens a pattern. After a value, a `/` divides. */
const BEFORE_PATTERN = /^(?:|[(,=:[!&|?{;<>+*%~^/-]|return|typeof|case|in|delete|void|throw|new|instanceof|else|do|await)$/
/** What can come before either: `if (x) /a/` and `(x) / a`. */
const BEFORE_EITHER = /^(?:[)}]|\+\+|--|of|yield)$/

/** A value the reader could not take as a literal. */
const UNKNOWN = Symbol('not a literal')

class Reader {
  i = 0
  /** The last word or character read that is not a space or a comment; `name` for a property's. */
  last = ''
  /** The text so far has two readings, or none, so what follows may not be what it seems. */
  unsure = false
  #nested = 0
  readonly text: string

  constructor(text: string) {
    this.text = text
  }

  match(pattern: RegExp): string | null {
    pattern.lastIndex = this.i
    const found = pattern.exec(this.text)?.[0] ?? null
    if (found !== null) this.i += found.length
    return found
  }

  /** Steps past spaces and comments. */
  space(): void {
    for (;;) {
      this.match(/\s+/y)
      if (this.text.startsWith('//', this.i)) this.#past('\n')
      else if (this.text.startsWith('/*', this.i)) this.#past('*/')
      else return
    }
  }

  #past(end: string): void {
    const at = this.text.indexOf(end, this.i + 2)
    this.i = at === -1 ? this.text.length : at + end.length
  }

  take(c: string): boolean {
    if (this.text.charAt(this.i) !== c) return false
    this.i += 1
    return true
  }

  /** At a quote: the string it opens, or `null` for a template that holds `${}` or one never closed. */
  string(raw = false): string | null {
    const quote = this.text.charAt(this.i)
    let out = ''
    let literal = true
    let from = this.i + 1
    this.i = from
    while (this.i < this.text.length) {
      const c = this.text.charAt(this.i)
      if (c === quote) {
        out += this.text.slice(from, this.i)
        this.i += 1
        return literal ? out : null
      }
      if (c === '\\') {
        out += this.text.slice(from, this.i)
        const start = this.i
        const value = this.#escape()
        out += raw ? this.text.slice(start, this.i) : value
        from = this.i
      } else if (quote === '`' && this.text.startsWith('${', this.i)) {
        literal = false
        this.i += 2
        this.#nested += 1
        if (this.#nested > DEEPEST) {
          this.unsure = true
          this.i = this.text.length
        } else {
          this.skip('}')
        }
        this.#nested -= 1
        this.i += 1
      } else {
        // JavaScript ends a quoted string on its own line.
        if (c === '\n' && quote !== '`') this.unsure = true
        this.i += 1
      }
    }
    return null
  }

  #escape(): string {
    this.i += 1
    const hex = this.match(/x[\da-fA-F]{2}|u[\da-fA-F]{4}|u\{[\da-fA-F]{1,6}\}/y)
    if (hex !== null) {
      const code = parseInt(hex.replace(/^[xu]\{?/, ''), 16)
      return code > 0x10ffff ? '' : String.fromCodePoint(code)
    }
    const c = this.text.charAt(this.i)
    this.i += 1
    return ESCAPES[c] ?? c
  }

  /** Steps past one string, comment, regular expression or word, or one character. */
  token(): void {
    const c = this.text.charAt(this.i)
    if (c === '"' || c === "'" || c === '`') {
      this.string()
      this.last = c
    } else if (c === '/' && /^\/[/*]/.test(this.text.slice(this.i, this.i + 2))) {
      this.space()
    } else if (c === '/') {
      this.#slash()
    } else {
      const word = this.match(WORD)
      if (word !== null) {
        this.last = this.last === '.' ? 'name' : word
        return
      }
      this.i += 1
      if (/\s/.test(c)) return
      this.last = (c === '+' || c === '-') && this.last === c ? c + c : c
    }
  }

  /** At a `/` that opens no comment: past the pattern it opens, or past it alone when it divides. */
  #slash(): void {
    const start = this.i
    if (BEFORE_PATTERN.test(this.last)) {
      this.last = 'pattern'
      if (this.match(PATTERN) !== null) return
      this.unsure = true
    } else {
      if (BEFORE_EITHER.test(this.last) && this.match(PATTERN) !== null) this.unsure = true
      this.last = '/'
    }
    this.i = start + 1
  }

  /** Steps to the first of `ends` outside every bracket, string and comment. */
  skip(ends: string): void {
    let depth = 0
    this.last = ''
    while (this.i < this.text.length) {
      const c = this.text.charAt(this.i)
      if (depth === 0 && ends.includes(c)) return
      if ('([{'.includes(c)) depth += 1
      else if (')]}'.includes(c)) depth -= 1
      this.token()
    }
  }

  /** One value, up to but not past the `,` or bracket that ends it. */
  value(depth = 0): unknown {
    this.space()
    const start = this.i
    const read = depth > DEEPEST ? UNKNOWN : this.#literal(depth)
    this.space()
    if (read !== UNKNOWN && /^(?:[,)\]}]|$)/.test(this.text.charAt(this.i))) return read
    this.i = start
    this.skip(',)]}')
    return UNKNOWN
  }

  #literal(depth: number): unknown {
    const c = this.text.charAt(this.i)
    if (c === '"' || c === "'" || c === '`') return this.string() ?? UNKNOWN
    if (c === '{') return this.#object(depth)
    if (c === '[') return this.#array(depth)
    const number = this.match(NUMBER)
    if (number !== null) return Number(number.replaceAll('_', ''))
    if (this.match(/String\.raw(?=`)/y) !== null) return this.string(true) ?? UNKNOWN
    switch (this.match(WORD)) {
      case 'true':
        return true
      case 'false':
        return false
      case 'null':
        return null
      default:
        return UNKNOWN
    }
  }

  #array(depth: number): unknown {
    const items: unknown[] = []
    this.i += 1
    for (;;) {
      this.space()
      if (this.take(']')) return items.includes(UNKNOWN) ? UNKNOWN : items
      if (this.i >= this.text.length) return UNKNOWN
      items.push(this.value(depth + 1))
      this.space()
      if (!this.take(',') && this.text.charAt(this.i) !== ']') return UNKNOWN
    }
  }

  #object(depth: number): unknown {
    const fields = this.fields(depth)
    return fields?.whole === true ? fields.args : UNKNOWN
  }

  /** At `{`: the fields whose values are literals, or `null` when the text is no object. */
  fields(depth = 0): { readonly args: Record<string, unknown>; readonly whole: boolean } | null {
    let args: Record<string, unknown> = {}
    let whole = true
    this.i += 1
    for (;;) {
      this.space()
      if (this.take('}')) return { args, whole }
      if (this.i >= this.text.length) return null
      const quoted = /["']/.test(this.text.charAt(this.i))
      const key = quoted ? this.string() : this.match(WORD)
      this.space()
      const value = key !== null && this.take(':') ? this.value(depth + 1) : UNKNOWN
      if (value === UNKNOWN) {
        whole = false
        // A spread or a computed key can replace any field before it.
        if (key === null) args = {}
        else args = Object.fromEntries(Object.entries(args).filter(([k]) => k !== key))
        this.skip(',}')
      } else if (key !== null) {
        args = { ...args, [key]: value }
      }
      this.space()
      if (!this.take(',') && this.text.charAt(this.i) !== '}') return null
    }
  }

  /** Just past a call's `(`: its arguments, and past its `)`. */
  callArgs(): { readonly args: Args; readonly whole: boolean } {
    this.space()
    if (this.take(')')) return { args: {}, whole: true }
    const start = this.i
    let read: { readonly args: Args; readonly whole: boolean } | null = null
    if (this.text.charAt(this.i) === '{') {
      read = this.fields()
    } else {
      const value = this.value()
      if (typeof value === 'string') read = { args: { input: value }, whole: true }
    }
    this.space()
    if (read !== null && this.take(')')) return read
    this.i = start
    this.skip(')')
    this.i += 1
    return { args: {}, whole: false }
  }
}

const CALL = /tools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(?:"([^"\\]+)"|'([^'\\]+)')\s*\])\s*\(/y
/**
 * All that may stand between a statement's start and a call that runs whenever the script reaches
 * the statement: `const r = await`, `const { output } = await`, `r = await`, `text((await`.
 */
const PLAIN_START =
  /^\s*(?:(?:(?:(?:const|let|var)\s+)?[\w$]+(?:\s*\.\s*[\w$]+)*|(?:const|let|var)\s*(?:\{[^=]*\}|\[[^=]*\]))\s*=\s*)?(?:text\s*\(\s*)?(?:\(\s*)*(?:await\s+)?$/
const PLAIN_CHARS = 200
/** A shell here-document's opening, as no script has outside a string. */
const HEREDOC = /<<-?[ \t]*(?:(["'])([\w.-]+)\1|\\?([A-Za-z_]\w*))/y

/** The calls written out in an `exec` input, or `null` when it is a shell command, as older versions send. */
export function scriptOf(text: string): Script | null {
  const opens = OPENS_LIKE_SCRIPT.test(text)
  if ((!opens && !text.includes('tools')) || /^\s*#/.test(text)) return null
  const reader = new Reader(text)
  const calls: ScriptCall[] = []
  /** Open `[` and `{`, and open `(`. */
  let blocks = 0
  let parens = 0
  let left = false
  /** The statement so far, comments left out and long words cut, for `PLAIN_START`. */
  let statement = ''
  while (reader.i < text.length) {
    const start = reader.i
    reader.space()
    if (reader.i > start) {
      statement += ' '
      continue
    }
    CALL.lastIndex = start
    const call = /[\w$.]/.test(text.charAt(start - 1)) ? null : CALL.exec(text)
    if (call !== null) {
      reader.i += call[0].length
      const { args, whole } = reader.callArgs()
      reader.last = ')'
      calls.push({
        name: call[1] ?? call[2] ?? call[3] ?? '',
        args,
        whole,
        text: text.slice(start, reader.i),
        certain: opens && blocks === 0 && !left && !reader.unsure && statement.length < PLAIN_CHARS && PLAIN_START.test(statement),
      })
      statement += 'tools()'
      continue
    }
    const c = text.charAt(start)
    if (c === '<' && opensHeredoc(text, start)) return null
    const property = reader.last === '.'
    reader.token()
    const word = text.slice(start, reader.i)
    if (LEAVES.has(word)) left = true
    if (c === '[' || c === '{') blocks += 1
    else if (c === ']' || c === '}') blocks -= 1
    else if (c === '(') parens += 1
    else if (c === ')') parens -= 1
    const outside = blocks === 0 && parens === 0
    if (outside && c === ';') {
      statement = ''
    } else if (outside && (word === 'const' || word === 'let') && !property) {
      // These open a statement, and none may stand behind a bare `if (x)`.
      statement = word
    } else if (outside && c === '}') {
      // A block's end ends the statement, unless what follows goes on with it, as in `const { a } = b`.
      reader.space()
      statement = /[\w$]/.test(text.charAt(reader.i)) ? '' : `${statement}} `
    } else if (statement.length < PLAIN_CHARS) {
      statement += word.slice(0, 20)
    }
  }
  return calls.length > 0 || opens ? { calls } : null
}

/** Whether the `<` at `at` opens a here-document that a later line closes. */
function opensHeredoc(text: string, at: number): boolean {
  HEREDOC.lastIndex = at
  const found = HEREDOC.exec(text)
  if (found === null) return false
  const end = found[2] ?? found[3] ?? ''
  return text.slice(HEREDOC.lastIndex).split('\n').slice(1).some((line) => line.trim() === end)
}
