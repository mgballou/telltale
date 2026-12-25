/**
 * A small reader of shell command lines: enough to tell which programs a logged command ran
 * and how each one's exit reaches the command's own.
 *
 * It keeps text apart from commands. A quoted argument, a `$(...)`, a heredoc body and a
 * comment never become a command, so a pull request body that quotes `gh pr merge` merges
 * nothing. What it does not follow (`if`, loops, variables) it leaves as words nobody
 * recognizes: a link is lost, never made up.
 *
 * Pure: no Node built-ins, no clock reads.
 */

/** What stands between one command and the next. */
type Joint = '&&' | '||' | '|' | ';' | '&' | 'end'

export interface ShellCommand {
  readonly words: readonly string[]
  /** Whether the call has a single command with no shell expansion that can supply output or arguments. */
  readonly isolatesOutput: boolean
  /**
   * True when a zero exit of the whole line proves this command ran and exited zero: it
   * reaches the end through `&&` alone, and no `||` stands before it.
   */
  readonly provenByExit: boolean
}

interface Heredoc {
  readonly end: string
  readonly indented: boolean
}

const HEREDOC = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/

class Scanner {
  i = 0
  readonly #heredocs: Heredoc[] = []
  readonly text: string

  constructor(text: string) {
    this.text = text
  }

  /** At `<<END`: notes the heredoc and steps past the marker. A here-string (`<<<`) is not one, from any of its signs. */
  heredoc(): boolean {
    if (this.text.startsWith('<<<', this.i) || this.text.charAt(this.i - 1) === '<') return false
    const found = HEREDOC.exec(this.text.slice(this.i, this.i + 200))
    const end = found?.[2] ?? found?.[3] ?? found?.[4]
    if (found === null || end === undefined) return false
    this.#heredocs.push({ end, indented: found[1] === '-' })
    this.i += found[0].length
    return true
  }

  /** At a newline: steps past it and past the bodies of the heredocs the line opened. */
  newline(): void {
    this.i += 1
    for (const doc of this.#heredocs.splice(0)) {
      while (this.i < this.text.length) {
        const stop = this.text.indexOf('\n', this.i)
        const line = this.text.slice(this.i, stop === -1 ? this.text.length : stop)
        this.i = stop === -1 ? this.text.length : stop + 1
        if ((doc.indented ? line.replace(/^\t+/, '') : line) === doc.end) break
      }
    }
  }

  single(): string {
    const stop = this.text.indexOf("'", this.i + 1)
    const end = stop === -1 ? this.text.length : stop
    const inner = this.text.slice(this.i + 1, end)
    this.i = end + 1
    return inner
  }

  /** At Bash's $'...': escaped quotes stay inside the argument. */
  ansi(): string {
    this.i += 2
    const start = this.i
    let escaped = false
    while (this.i < this.text.length && this.text.charAt(this.i) !== "'") {
      if (this.text.charAt(this.i) === '\\') {
        escaped = true
        this.i += 2
      } else {
        this.i += 1
      }
    }
    const value = escaped ? '$' : this.text.slice(start, this.i)
    this.i += 1
    return value
  }

  double(): string {
    let out = ''
    this.i += 1
    while (this.i < this.text.length) {
      const c = this.text.charAt(this.i)
      if (c === '"') {
        this.i += 1
        return out
      }
      if (c === '\\') {
        out += this.text.charAt(this.i + 1)
        this.i += 2
      } else if (c === '`' || this.text.startsWith('$(', this.i)) {
        out += this.substitution()
      } else {
        out += c
        this.i += 1
      }
    }
    return out
  }

  /** At a backtick or `$(`: steps past the whole substitution. Its text is not known, so it reads as `$`. */
  substitution(): string {
    if (this.text.charAt(this.i) === '`') {
      this.i += 1
      while (this.i < this.text.length && this.text.charAt(this.i) !== '`') this.i += this.text.charAt(this.i) === '\\' ? 2 : 1
      this.i += 1
      return '$'
    }
    this.i += 2
    let depth = 1
    while (this.i < this.text.length && depth > 0) {
      const c = this.text.charAt(this.i)
      if (this.text.startsWith("$'", this.i)) this.ansi()
      else if (c === "'") this.single()
      else if (c === '"') this.double()
      else if (c === '\\') this.i += 2
      else if (c === '\n') this.newline()
      else if (c === '<' && this.heredoc()) continue
      else {
        if (c === '(') depth += 1
        if (c === ')') depth -= 1
        this.i += 1
      }
    }
    return '$'
  }
}

interface Piece {
  readonly words: string[]
  after: Joint
}

function piecesOf(text: string): readonly Piece[] {
  const s = new Scanner(text)
  const pieces: Piece[] = []
  let words: string[] = []
  let word: string | null = null
  const endWord = (): void => {
    if (word !== null) words.push(word)
    word = null
  }
  const endPiece = (after: Joint): void => {
    endWord()
    if (words.length > 0) pieces.push({ words, after })
    words = []
  }
  while (s.i < text.length) {
    const c = text.charAt(s.i)
    if (text.startsWith("$'", s.i)) word = (word ?? '') + s.ansi()
    else if (c === "'") word = (word ?? '') + s.single()
    else if (c === '"') word = (word ?? '') + s.double()
    else if (c === '`' || text.startsWith('$(', s.i)) word = (word ?? '') + s.substitution()
    else if (c === '\\') {
      if (text.charAt(s.i + 1) !== '\n') word = (word ?? '') + text.charAt(s.i + 1)
      s.i += 2
    } else if (c === '\n') {
      endPiece(';')
      s.newline()
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      s.i += 1
    } else if (c === '#' && word === null) {
      while (s.i < text.length && text.charAt(s.i) !== '\n') s.i += 1
    } else if (c === '<' && s.heredoc()) {
      endWord()
    } else if (text.startsWith('&&', s.i) || text.startsWith('||', s.i)) {
      endPiece(c === '&' ? '&&' : '||')
      s.i += 2
    } else if (c === '&' && (/[<>]/.test(text.charAt(s.i - 1)) || text.charAt(s.i + 1) === '>')) {
      // `&>file` starts a redirection; the `&` in `2>&1` or `<&-` goes on with one.
      if (!/[<>]/.test(text.charAt(s.i - 1))) endWord()
      word = (word ?? '') + c
      s.i += 1
    } else if (c === '&' || c === '|') {
      endPiece(c)
      s.i += 1
    } else if (c === ';' || c === '(' || c === ')') {
      endPiece(';')
      s.i += 1
    } else {
      // A redirection ends the word before it, unless that is its file descriptor.
      if ((c === '<' || c === '>') && !/[<>&]/.test(text.charAt(s.i - 1)) && !/^\d+$/.test(word ?? '')) endWord()
      word = (word ?? '') + c
      s.i += 1
    }
  }
  endPiece('end')
  const last = pieces.at(-1)
  // A trailing `;`, newline or `)` ends the line without changing its exit.
  if (last?.after === ';') last.after = 'end'
  return pieces
}

const SHELL = /^(?:.*\/)?(?:ba|z|da)?sh$/
const ASSIGNMENT = /^[A-Za-z_]\w*=/

/** The words without a leading `NAME=value` or `timeout 60`. */
function programOf(words: readonly string[]): readonly string[] {
  let at = 0
  while (ASSIGNMENT.test(words[at] ?? '')) at += 1
  if (words[at] === 'timeout' && /^\d/.test(words[at + 1] ?? '')) at += 2
  return words.slice(at)
}

/** Every command on a line, in order. `bash -lc '...'` gives the commands inside it. */
export function shellCommandsOf(text: string): readonly ShellCommand[] {
  // Codex logs an argument list, which reads as one line with its quotes gone.
  const line = text.replace(/^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+-\w*c\s+(?!['"])/, '')
  const pieces = piecesOf(line)
  const only = pieces[0]
  // The tokenizer discards heredocs and substitutions and does not evaluate expansions.
  // Those can supply their own output or turn an argument into a dry-run flag.
  const isolatesOutput = pieces.length === 1 && only?.after === 'end' && !/[$`<*?{[]/.test(line)
  if (pieces.length === 1 && only?.words.length === 3 && SHELL.test(only.words[0] ?? '') && /^-\w*c$/.test(only.words[1] ?? '')) {
    return shellCommandsOf(only.words[2] ?? '').map((command) => ({
      ...command,
      isolatesOutput: isolatesOutput && command.isolatesOutput,
    }))
  }
  return pieces.map((piece, i) => {
    let proven = pieces.slice(i).every((p) => p.after === '&&' || p.after === 'end')
    for (let j = i - 1; j >= 0; j -= 1) {
      const joint = pieces[j]?.after
      if (joint === ';' || joint === '&') break
      if (joint === '||') proven = false
    }
    return { words: programOf(piece.words), provenByExit: proven, isolatesOutput }
  })
}
