// A step's diff text as numbered lines. A patch with `@@ -a,b +c,d @@` hunks numbers from them;
// the logs give a plain edit only its old and new text, so those lines count from 1.

export interface DiffLine {
  readonly kind: 'add' | 'del' | 'context' | 'meta'
  /** The line's number: in the old text for a removed line, else in the new. */
  readonly no: number | null
  readonly text: string
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

export function diffLines(diff: string): DiffLine[] {
  const raw = diff.split('\n')
  // A plain edit opens with the file's two header lines; the panel names the file itself.
  const body = raw[0]?.startsWith('--- ') === true && raw[1]?.startsWith('+++ ') === true ? raw.slice(2) : raw
  let before = 1
  let after = 1
  return body.map((line): DiffLine => {
    const hunk = HUNK.exec(line)
    if (hunk !== null) {
      before = Number(hunk[1])
      after = Number(hunk[2])
    }
    if (line.startsWith('@@ ') || line.startsWith('*** ')) {
      if (line.startsWith('@@ edit ')) {
        before = 1
        after = 1
      }
      return { kind: 'meta', no: null, text: line }
    }
    if (line.startsWith('+')) return { kind: 'add', no: after++, text: line.slice(1) }
    if (line.startsWith('-')) return { kind: 'del', no: before++, text: line.slice(1) }
    before += 1
    return { kind: 'context', no: after++, text: line.startsWith(' ') ? line.slice(1) : line }
  })
}
