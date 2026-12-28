import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { absPath, instant, ScanIndex, sourceId } from 'agent-logs'
import type { AbsPath, ScanHost, Source } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { afterEach, describe, expect, it } from 'vitest'

import type { Reported } from '../../app-check-mac/home.ts'
import { differences, reportedIn, writeHome } from '../../app-check-mac/home.ts'
import { ROOT_OF, teamPlan } from '../../app-check-m2/corpus.ts'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const realGit = (cwd: AbsPath): AbsPath | null => {
  const done = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' })
  return done.status === 0 ? absPath(done.stdout.trim()) : null
}

async function scan(home: string, gitCommonDir: ScanHost['gitCommonDir']): Promise<Reported> {
  const sources = Object.entries(ROOT_OF).map(([runner, below]): Source => ({
    id: sourceId(`src-${runner}`), label: 'Ada MacBook', runner: runner as keyof typeof ROOT_OF, rootPath: absPath(join(home, below)),
    fileCount: 0, totalBytes: 0, minStartedAt: null, maxEndedAt: null, lastScannedAt: null, malformedLineCount: 0,
    unreadableFileCount: 0, unknownEventCount: 0, hasRecoveredHistory: false, status: 'ok', hasPlanWindow: false,
  }))
  const index = ScanIndex.fromSnapshot(null)
  await index.update(nodeFileAccess(), { gitCommonDir, agySummaries: () => Promise.resolve([]) }, sources, { now: instant(Date.now()), mode: 'full' })
  const saved = sources.map((s) => ({ runner: s.runner, label: s.label, host: { kind: 'local' }, lastScannedAt: 1 }))
  return reportedIn(JSON.parse(JSON.stringify(index.snapshot())), { sources: saved })
}

describe('the made-up home of the Mac check', () => {
  it('holds what it says, when the reader asks Git, and shows it when nobody does', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'runs-mac-home-')))
    made.push(home)
    const want = writeHome(home, teamPlan(60, 7, Date.UTC(2026, 11, 3)))
    expect(want.runs).toBe(60)
    expect(want.inWorktree).toBeGreaterThan(0)
    expect(Object.keys(want.byRunner).sort()).toEqual(['agy', 'claude_code', 'codex'])

    const got = await scan(home, (cwd) => Promise.resolve(realGit(cwd)))
    expect(differences(want, got)).toEqual([])

    // An app that never asks Git files the second worktree's runs as a project of their own.
    const unasked = differences(want, await scan(home, () => Promise.resolve('unsupported')))
    expect(unasked).toContain(`projects: the corpus has ${String(want.projects)}, the app reported ${String(want.projects + 1)}`)
  })

  it('names a missing runner, a wrong host and a missing source', () => {
    const want = { runs: 2, projects: 1, byRunner: { codex: 1, agy: 1 }, byProject: { orchard: 2 }, inWorktree: 0 }
    const entry = { runner: 'codex', projectId: '/p/orchard', projectName: 'orchard' }
    const got = reportedIn({ entries: [entry] }, { sources: [{ runner: 'codex', label: 'x', host: { kind: 'windows' }, lastScannedAt: 5 }] })
    expect(differences(want, got)).toEqual([
      'runs: the corpus has 2, the app reported 1',
      'runs by agy: the corpus has 1, the app reported 0',
      'runs in orchard: the corpus has 2, the app reported 1',
      'sources for agy: the corpus has 1, the app reported 0',
      'the codex source is on "windows", not on this computer',
    ])
    expect(reportedIn(null, null)).toEqual({ runs: 0, projects: 0, byRunner: {}, byProject: {}, sources: [] })
  })
})
