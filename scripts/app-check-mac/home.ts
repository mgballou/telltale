// A made-up home folder for the Mac check, and what the app must find in it.
//
// The corpus of `app-check-m2/corpus.ts` goes into the three default log folders of one home,
// so the app has to find them itself. Its logs name `/home/dev/projects/...`; here each of
// those folders is made real, as a Git repository in the made-up home. One project's Codex
// runs move to a second worktree of its repository: they count as that project only if the
// app asked Git, so the project count shows that it did.

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RunPlan, Runner } from '../app-check-m2/corpus.ts'
import { ROOT_OF, teamPlan, writeCorpus } from '../app-check-m2/corpus.ts'

/** The folder the corpus's logs name. */
const LOGGED = '/home/dev/projects/'
/** The project whose Codex runs ran in a second worktree. */
const SPLIT = 'proj-01'

export interface Expected {
  readonly runs: number
  readonly projects: number
  readonly byRunner: Readonly<Record<string, number>>
  readonly byProject: Readonly<Record<string, number>>
  /** Runs whose logs name the second worktree, not the repository. */
  readonly inWorktree: number
}

export const countOf = (names: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const name of [...names].sort()) out[name] = (out[name] ?? 0) + 1
  return out
}

function git(...args: readonly string[]): void {
  const done = spawnSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { encoding: 'utf8' })
  if (done.status !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${done.stderr.trim()}`)
}

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? filesUnder(path) : [path]
  })

/** Fills `home`, a full path with no link in it, and says what the app must find there. */
export function writeHome(home: string, plan: readonly RunPlan[] = teamPlan(300)): Expected {
  // One computer, so one source: `.` puts the runners' folders straight into the home.
  const manifest = writeCorpus(home, plan.map((run) => ({ ...run, source: '.' })))
  const projects = join(home, 'projects')
  const worktree = join(home, 'trees', `${SPLIT}-docs`)
  let inWorktree = 0
  for (const runner of Object.keys(ROOT_OF) as Runner[]) {
    for (const file of filesUnder(join(home, ROOT_OF[runner]))) {
      const text = readFileSync(file, 'utf8')
      const split = runner === 'codex' && text.includes(`${LOGGED}${SPLIT}"`)
      if (split) inWorktree += 1
      const moved = split ? text.replaceAll(`${LOGGED}${SPLIT}`, worktree) : text
      writeFileSync(file, moved.replaceAll(LOGGED, `${projects}/`))
    }
  }
  const names = plan.map((run) => run.project)
  for (const name of new Set(names)) git('init', '--quiet', join(projects, name))
  mkdirSync(join(home, 'trees'), { recursive: true })
  git('-C', join(projects, SPLIT), 'commit', '--quiet', '--allow-empty', '-m', 'start')
  git('-C', join(projects, SPLIT), 'worktree', 'add', '--quiet', '--detach', worktree)
  return { runs: manifest.runs, projects: manifest.projects, byRunner: manifest.byRunner, byProject: countOf(names), inWorktree }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const listOf = (v: unknown, key: string): Record<string, unknown>[] => {
  const list = isRecord(v) ? v[key] : undefined
  return Array.isArray(list) ? list.filter(isRecord) : []
}
const text = (v: unknown): string => (typeof v === 'string' ? v : '?')

/** What the app reported, from the index and the source list it saved. */
export interface Reported {
  readonly runs: number
  readonly projects: number
  readonly byRunner: Readonly<Record<string, number>>
  readonly byProject: Readonly<Record<string, number>>
  readonly sources: readonly { readonly runner: string; readonly label: string; readonly host: string; readonly scanned: boolean }[]
}

export function reportedIn(index: unknown, config: unknown): Reported {
  const entries = listOf(index, 'entries')
  return {
    runs: entries.length,
    projects: new Set(entries.map((e) => text(e['projectId']))).size,
    byRunner: countOf(entries.map((e) => text(e['runner']))),
    byProject: countOf(entries.map((e) => text(e['projectName']))),
    sources: listOf(config, 'sources').map((s) => ({
      runner: text(s['runner']),
      label: text(s['label']),
      host: isRecord(s['host']) ? text(s['host']['kind']) : '?',
      scanned: typeof s['lastScannedAt'] === 'number',
    })),
  }
}

/** Every way the app's report differs from the corpus; empty when they agree. */
export function differences(want: Expected, got: Reported): string[] {
  const off: string[] = []
  const compare = (what: string, a: number, b: number): void => {
    if (a !== b) off.push(`${what}: the corpus has ${String(a)}, the app reported ${String(b)}`)
  }
  const each = (what: string, a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): void => {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) compare(`${what} ${key}`, a[key] ?? 0, b[key] ?? 0)
  }
  compare('runs', want.runs, got.runs)
  compare('projects', want.projects, got.projects)
  each('runs by', want.byRunner, got.byRunner)
  each('runs in', want.byProject, got.byProject)
  each('sources for', countOf(Object.keys(want.byRunner)), countOf(got.sources.map((s) => s.runner)))
  for (const s of got.sources) if (s.host !== 'local') off.push(`the ${s.runner} source is on "${s.host}", not on this computer`)
  return off
}
