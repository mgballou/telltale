/**
 * What a run's log says about delivery: the pull requests it opened, reviewed and merged, and
 * the commits it made and pushed.
 *
 * A mark comes from a `git` or `gh` command the run ran, with the result that command printed:
 *
 * | Mark | Evidence |
 * | --- | --- |
 * | `opened` | `gh pr create` printed the pull request's address |
 * | `committed` | `git commit` printed `[branch 1a2b3c4]` |
 * | `pushed` | `git push` printed `1a2b3c4..5d6e7f8  branch -> branch` |
 * | `reviewed` | `gh pr review` with an answer flag |
 * | `merged` | `gh pr merge` |
 * | `looked` | another `gh pr` command, or a checkout of a commit |
 *
 * `gh` prints nothing for a review or a merge outside a terminal, so those two rest on the
 * exit. Where the log does not show it (a pipe, a `;`, a call with no result), the mark is kept
 * as `confirmed: false`. A command that failed leaves no mark.
 *
 * A branch name and a title are never a link: two goals can share either. A push to `main`
 * keeps only its new commit, since its old one is whatever landed before.
 *
 * Only addresses of the form `https://<host>/<owner>/<repo>/pull/<n>` are read.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import { isRecord } from '../head.js'
import type { Instant } from '../primitives.js'
import type { RunnerKind } from '../runner.js'
import type { ShellCommand } from './shell.js'
import { shellCommandsOf } from './shell.js'

export type ReviewAnswer = 'approved' | 'changes-requested' | 'commented'

export type DeliveryMark =
  /** `commit` is the last one the same session made in the same folder; `null` when the log does not show it. */
  | { readonly kind: 'opened'; readonly at: Instant; readonly pullRequest: string; readonly commit: string | null }
  | { readonly kind: 'committed'; readonly at: Instant; readonly commit: string }
  /** `from` is `null` for a push to a trunk branch. */
  | { readonly kind: 'pushed'; readonly at: Instant; readonly from: string | null; readonly to: string; readonly pullRequest: string | null }
  | { readonly kind: 'reviewed'; readonly at: Instant; readonly pullRequest: string; readonly answer: ReviewAnswer; readonly confirmed: boolean }
  | { readonly kind: 'merged'; readonly at: Instant; readonly pullRequest: string; readonly confirmed: boolean }
  | { readonly kind: 'looked'; readonly at: Instant; readonly pullRequest: string | null; readonly commit: string | null }

/** The delivery part of a run's index entry. */
export interface RunDelivery {
  /** Oldest first, at most `MARKS_CAP`. */
  readonly marks: readonly DeliveryMark[]
  /** True when the run had more marks than are kept. */
  readonly cut: boolean
  /** When the run's last turn ended, by its own log; `null` when the log does not say it did. */
  readonly turnEndedAt: Instant | null
}

export const MARKS_CAP = 500

const ADDRESS = /^https?:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i

/** A pull request's address in one spelling, or `null` when `text` is not one. */
export function pullRequestAddress(text: string): string | null {
  const [, host, owner, repo, number] = ADDRESS.exec(text.trim()) ?? []
  if (host === undefined || owner === undefined || repo === undefined || number === undefined) return null
  return `https://${host}/${owner}/${repo}/pull/${String(Number(number))}`.toLowerCase()
}

/** A commit id of 7 to 40 hex digits in lower case, or `null`. */
export function commitId(text: string): string | null {
  const id = text.trim().toLowerCase()
  return /^[0-9a-f]{7,40}$/.test(id) ? id : null
}

/** Whether two ids, either of them shortened, name one commit. */
export const sameCommit = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a)

/* ------------------------------------------------------------ the result -- */

type Exit = 'zero' | 'failed' | 'unknown'

interface Result {
  readonly exit: Exit
  readonly text: string
}

const NO_RESULT: Result = { exit: 'unknown', text: '' }

/** A result's text, out of the JSON some Codex versions wrap it in, and the exit that JSON gives. */
function unwrapped(output: string): { readonly text: string; readonly code: number | null } {
  if (!['{', '['].includes(output.trimStart().charAt(0))) return { text: output, code: null }
  try {
    const parsed: unknown = JSON.parse(output)
    if (Array.isArray(parsed)) {
      return { text: parsed.map((p: unknown) => (isRecord(p) && typeof p['text'] === 'string' ? p['text'] : '')).join('\n'), code: null }
    }
    if (isRecord(parsed) && typeof parsed['output'] === 'string') {
      const meta = parsed['metadata']
      const code = isRecord(meta) ? meta['exit_code'] : parsed['exit_code']
      return { text: parsed['output'], code: typeof code === 'number' ? code : null }
    }
  } catch {
    /* text that only starts like JSON */
  }
  return { text: output, code: null }
}

/**
 * Claude Code marks a non-zero exit as an error. Codex and Antigravity do not, so their exit
 * is known only where the log gives it, apart (`exitCode`) or in the result's text.
 */
function resultOf(runner: RunnerKind, isError: boolean, output: string | null, exitCode: number | null): Result {
  const { text, code } = unwrapped(output ?? '')
  if (isError) return { exit: 'failed', text }
  if (exitCode !== null) return { exit: exitCode === 0 ? 'zero' : 'failed', text }
  if (runner === 'claude_code') return { exit: text.startsWith('Command running in background') ? 'unknown' : 'zero', text }
  const stated = code ?? /^(?:Process exited with code|Exit code:) (-?\d+)/m.exec(text)?.[1]
  return { exit: stated === undefined ? 'unknown' : Number(stated) === 0 ? 'zero' : 'failed', text }
}

/* ----------------------------------------------------------- the commands -- */

interface Folder {
  commit: string | null
  /** The pull request whose branch is checked out here, when the log shows it. */
  on: string | null
}

/** `gh pr` flags that take a value, so the value is not read as the pull request. */
const GH_VALUES: ReadonlySet<string> = new Set([
  '-b', '--body', '-F', '--body-file', '-R', '--repo', '-t', '--title', '-B', '--base', '-H', '--head', '-l', '--label',
  '-m', '--milestone', '-p', '--project', '-T', '--template', '--json', '-q', '--jq', '--subject', '--match-head-commit',
  '-A', '--author-email', '--reviewer', '--assignee', '--branch',
])
/** Whether `flag` of `gh pr <verb>` takes a value. A merge's `-m` is its method, `--merge`, and takes none. */
const takesValue = (verb: string, flag: string): boolean => GH_VALUES.has(flag) && !(verb === 'merge' && flag === '-m')

/** Commands after which the folder's last commit is no longer the one its log last printed. */
const MOVES_HEAD: ReadonlySet<string> = new Set(['checkout', 'switch', 'reset', 'rebase', 'merge', 'cherry-pick', 'pull', 'am', 'revert'])
const TRUNK = /^(?:refs\/heads\/)?(?:main|master|trunk)$/

const COMMITTED = /^\[[^\]\n]*?\b([0-9a-f]{7,40})\] /gm
const PUSHED = /^[ \t]*[+*]?[ \t]*([0-9a-f]{7,40})\.\.\.?([0-9a-f]{7,40})[ \t]+\S+[ \t]+->[ \t]+(\S+)/gm
const ADDRESS_LINE = /^https?:\/\/\S+\/pull\/\d+[ \t]*$/gm

const flagValue = (words: readonly string[], ...names: readonly string[]): string | null => {
  for (const [i, word] of words.entries()) {
    if (names.includes(word)) return words[i + 1] ?? null
    for (const name of names) if (name.startsWith('--') && word.startsWith(`${name}=`)) return word.slice(name.length + 1)
  }
  return null
}

/** A redirection such as `2>&1` or `>file`. One that ends at its operator has its file in the next word. */
const REDIRECTION = /^(?:\d+|&)?[<>]/
const OPEN_REDIRECTION = /^(?:\d+|&)?[<>]+&?$/

function positionals(verb: string, words: readonly string[]): readonly string[] {
  const found: string[] = []
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? ''
    if (takesValue(verb, word) || OPEN_REDIRECTION.test(word)) i += 1
    else if (!word.startsWith('-') && !REDIRECTION.test(word)) found.push(word)
  }
  return found
}

/** The pull request a `gh pr` command names. A bare number needs `--repo`, or the branch checked out here. */
function namedPullRequest(verb: string, words: readonly string[], on: string | null): string | null {
  const name = positionals(verb, words)[0]
  if (name === undefined) return on
  const address = pullRequestAddress(name)
  if (address !== null) return address
  const number = /^#?(\d+)$/.exec(name)?.[1]
  if (number === undefined) return null
  const repo = flagValue(words, '-R', '--repo')
  if (repo !== null) return pullRequestAddress(`https://${repo.split('/').length === 2 ? `github.com/${repo}` : repo}/pull/${number}`)
  return on?.endsWith(`/pull/${number}`) === true ? on : null
}

function answerOf(words: readonly string[]): ReviewAnswer | null {
  const flags = words.filter((_, i) => !GH_VALUES.has(words[i - 1] ?? ''))
  if (flags.includes('--request-changes') || flags.includes('-r')) return 'changes-requested'
  if (flags.includes('--approve') || flags.includes('-a')) return 'approved'
  return flags.includes('--comment') || flags.includes('-c') ? 'commented' : null
}

/** A `git` command without its global options, and the folder `-C` names. */
function gitOf(words: readonly string[]): { readonly verb: string; readonly args: readonly string[]; readonly folder: string | null } {
  let folder: string | null = null
  let i = 1
  while (words[i]?.startsWith('-') === true) {
    if (words[i] === '-C') folder = words[i + 1] ?? null
    i += words[i] === '-C' || words[i] === '-c' ? 2 : 1
  }
  return { verb: words[i] ?? '', args: words.slice(i + 1), folder }
}

/** A dry-run flag or an argument whose expansion could supply one. */
function unprovenPushArg(arg: string): boolean {
  const dryRun = arg.startsWith('--dr') && '--dry-run'.startsWith(arg)
  return dryRun || /^-[vqfud46]*n/.test(arg) || arg.includes('$')
}

/** One session's folders, by the path its commands name; `''` is wherever the shell stands. */
type Folders = Map<string, Folder>

const RELEVANT = /\b(?:git|gh|cd)\b/

/** The marks one command line leaves, in the order it ran. Moves `folders` along. */
function marksOf(commands: readonly ShellCommand[], result: Result, at: Instant, folders: Folders, startsIn: string | null): readonly DeliveryMark[] {
  const marks: DeliveryMark[] = []
  const { text } = result
  const confirmed = (c: ShellCommand): boolean => c.provenByExit && result.exit === 'zero'
  const failed = result.exit === 'failed' && commands.length === 1
  const commits = [...text.matchAll(COMMITTED)].map((m) => m[1] ?? '')
  const commitCalls = commands.filter((c) => c.words[0] === 'git' && gitOf(c.words).verb === 'commit').length
  const creates = commands.filter((c) => c.words[0] === 'gh' && c.words[1] === 'pr' && c.words[2] === 'create').length
  let place = startsIn ?? ''
  const folderAt = (key: string): Folder => {
    const known = folders.get(key) ?? { commit: null, on: null }
    folders.set(key, known)
    return known
  }

  for (const command of commands) {
    const { words } = command
    if (words[0] === 'cd') {
      const to = words[1] ?? '~'
      const absolute = /^(?:[~/\\]|[A-Za-z]:)/.test(to)
      place = absolute ? to : `${place}/${to}`
      if (startsIn === null) {
        // The shell may stay there for the next command, which would then name no folder. And
        // a relative path means another folder each time the shell stands somewhere else.
        folders.delete('')
        if (!absolute) folders.delete(place)
      }
      continue
    }
    if (words[0] === 'git') {
      const git = gitOf(words)
      const folder = folderAt(git.folder ?? place)
      if (git.verb === 'commit') {
        // One printed id for each commit, or no telling which was the last.
        folder.commit = commits.length === commitCalls ? (commits.shift() ?? null) : null
        if (folder.commit !== null) marks.push({ kind: 'committed', at, commit: folder.commit })
      } else if (git.verb === 'push') {
        // Fetches, nested commands and other producers can print the same range.
        if (!command.isolatesOutput || git.args.some(unprovenPushArg)) continue
        for (const [, from, to, ref] of text.matchAll(PUSHED)) {
          if (from === undefined || to === undefined || ref === undefined) continue
          const trunk = TRUNK.test(ref)
          marks.push({ kind: 'pushed', at, from: trunk ? null : from, to, pullRequest: null })
        }
      } else if (!failed) {
        if (['checkout', 'switch', 'worktree'].includes(git.verb)) {
          const commit = git.args.map(commitId).find((id) => id !== null) ?? null
          if (commit !== null) marks.push({ kind: 'looked', at, pullRequest: null, commit })
        }
        if (MOVES_HEAD.has(git.verb)) folder.commit = null
        if ((git.verb === 'checkout' && !git.args.includes('--')) || git.verb === 'switch') folder.on = null
      }
      continue
    }
    if (words[0] !== 'gh' || words[1] !== 'pr') continue
    const folder = folderAt(place)
    const verb = words[2] ?? ''
    const args = words.slice(3)
    switch (verb) {
      case 'create': {
        const printed = [...text.matchAll(ADDRESS_LINE)].at(-1)?.[0]
        const address = printed === undefined ? null : pullRequestAddress(printed)
        // `gh` prints the address of the one already open when it refuses a second.
        if (address === null || creates !== 1 || failed || text.includes('already exists')) break
        const elsewhere = flagValue(args, '-H', '--head') !== null
        marks.push({ kind: 'opened', at, pullRequest: address, commit: elsewhere ? null : folder.commit })
        folder.commit = null
        folder.on = elsewhere ? null : address
        break
      }
      case 'review': {
        const address = namedPullRequest(verb, args, folder.on)
        const answer = answerOf(args)
        if (address !== null && answer !== null && !failed) marks.push({ kind: 'reviewed', at, pullRequest: address, answer, confirmed: confirmed(command) })
        break
      }
      case 'merge': {
        const address = namedPullRequest(verb, args, folder.on)
        // `--auto` merges later, if at all.
        if (address === null || failed || args.includes('--auto') || args.includes('--disable-auto')) break
        marks.push({ kind: 'merged', at, pullRequest: address, confirmed: confirmed(command) })
        break
      }
      default: {
        const address = namedPullRequest(verb, args, folder.on)
        if (failed) break
        if (verb === 'checkout') {
          folder.on = confirmed(command) ? address : null
          folder.commit = null
        }
        if (address !== null) marks.push({ kind: 'looked', at, pullRequest: address, commit: null })
      }
    }
  }
  return marks
}

/* -------------------------------------------------------------- the trace -- */

interface PendingCall {
  readonly session: string
  readonly at: Instant
  readonly folder: string | null
  readonly commands: readonly ShellCommand[]
}

const lookedAt = (mark: Extract<DeliveryMark, { kind: 'looked' }>): string => `${mark.pullRequest ?? ''} ${mark.commit ?? ''}`

/** Reads the marks of one run as its events arrive. */
export class DeliveryTrace {
  readonly #marks: DeliveryMark[] = []
  /** The marks each call left, for `drop`. */
  readonly #left = new Map<string, DeliveryMark[]>()
  readonly #looked = new Set<string>()
  readonly #pending = new Map<string, PendingCall>()
  readonly #sessions = new Map<string, Folders>()
  readonly #runner: RunnerKind
  #turnEndedAt: Instant | null = null

  constructor(runner: RunnerKind) {
    this.#runner = runner
  }

  /** `folder` is where the runner says the command started; `null` when it says nothing. */
  call(session: string, callId: string, command: string, at: Instant, folder: string | null = null): void {
    if (RELEVANT.test(command)) this.#pending.set(callId, { session, at, folder, commands: shellCommandsOf(command) })
  }

  /** Whether this call's output is needed, so an adapter can skip the rest. */
  wants(callId: string): boolean {
    return this.#pending.has(callId)
  }

  /** `exitCode` is the command's own, when the log gives it apart from the output. */
  result(callId: string, isError: boolean, output: string | null, at: Instant, exitCode: number | null = null): void {
    const call = this.#pending.get(callId)
    if (call === undefined) return
    this.#pending.delete(callId)
    let folders = this.#sessions.get(call.session)
    if (folders === undefined) {
      folders = new Map()
      this.#sessions.set(call.session, folders)
    }
    for (const mark of marksOf(call.commands, resultOf(this.#runner, isError, output, exitCode), at, folders, call.folder)) {
      if (mark.kind === 'looked') {
        const key = lookedAt(mark)
        if (this.#looked.has(key)) continue
        this.#looked.add(key)
      }
      this.#marks.push(mark)
      this.#left.set(callId, [...(this.#left.get(callId) ?? []), mark])
    }
  }

  /** Takes back a call and any marks it left: a better record of it has come. */
  drop(callId: string): void {
    this.#pending.delete(callId)
    for (const mark of this.#left.get(callId) ?? []) {
      this.#marks.splice(this.#marks.lastIndexOf(mark), 1)
      if (mark.kind === 'looked') this.#looked.delete(lookedAt(mark))
    }
    this.#left.delete(callId)
  }

  /** The root's turn ended at `at`, or with `null` it goes on. */
  turn(endedAt: Instant | null): void {
    this.#turnEndedAt = endedAt
  }

  /** What the run shows so far. A review or merge with no result yet counts, unconfirmed. */
  delivery(): RunDelivery {
    const open = [...this.#pending.values()].flatMap((call) =>
      marksOf(call.commands, NO_RESULT, call.at, new Map([...(this.#sessions.get(call.session) ?? [])].map(([key, f]) => [key, { ...f }])), call.folder),
    )
    const all = [...this.#marks, ...open.filter((m) => m.kind === 'reviewed' || m.kind === 'merged')].sort((a, b) => a.at - b.at)
    return { marks: all.slice(0, MARKS_CAP), cut: all.length > MARKS_CAP, turnEndedAt: this.#turnEndedAt }
  }
}
