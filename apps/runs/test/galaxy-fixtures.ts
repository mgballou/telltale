// Fictional rows and views for the galaxy tests. Names and paths are made up.

import { absPath, dollars, duration, instant, PRICES_VERSION, projectId, runId, sourceId } from 'agent-logs'
import type { Project } from 'agent-logs'

import type { GalaxyRun, IndexRow, IndexView, ProjectGalaxy } from '../src/reader/api'

const T0 = Date.parse('2026-11-21T12:00:00Z')

export function row(i: number, more: Partial<IndexRow> = {}): IndexRow {
  return {
    runId: runId(`run-${String(i)}`),
    sourceId: sourceId('src-a'),
    sourceLabel: 'dana-mbp',
    projectId: projectId('/home/dev/projects/web-app'),
    projectName: 'web-app',
    runner: 'claude_code',
    rootFilePath: absPath(`/home/dev/.claude/projects/run-${String(i)}.jsonl`),
    title: 'A run',
    primaryModel: 'claude-opus-5',
    startedAt: instant(T0 - i * 3_600_000),
    endedAt: instant(T0 - i * 3_600_000 + 60_000),
    wallDuration: duration(60_000),
    activeDuration: duration(60_000),
    stepCount: 1,
    subAgentCount: 0,
    turnCount: 1,
    waitCount: 0,
    totalWaitDuration: duration(0),
    toolCounts: { Read: 1, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 },
    tokensByModel: [],
    tokensTotal: 840_000,
    costEstimate: { kind: 'priced', dollars: dollars(0.42), priceTableVersion: PRICES_VERSION },
    ...more,
  }
}

export function project(id: string, name: string, x: number, y: number, runs: number): Project {
  return { id: projectId(id), name, repoRoot: null, worktreePaths: [], galaxyCenter: { x, y }, galaxyRadius: 9.5 * Math.sqrt(runs) }
}

export function galaxy(p: Project, runs: readonly GalaxyRun[]): ProjectGalaxy {
  return { project: p, totalRuns: runs.length, visibleRuns: runs.filter((r) => r.visible).length, runs }
}

export function viewOf(galaxies: readonly ProjectGalaxy[], labels: readonly string[] = ['dana-mbp']): IndexView {
  return {
    range: '30d',
    window: { start: instant(T0 - 30 * 86_400_000), end: instant(T0) },
    brushRange: null,
    visibleCostEstimate: { kind: 'priced', dollars: dollars(0), priceTableVersion: PRICES_VERSION },
    visibleTokens: 0,
    modelBuckets: [],
    sourceGroups: labels.map((label) => ({ label, enabled: true, runCount: 0, sourceIds: [sourceId('src-a')], status: 'ok' })),
    projectGalaxies: galaxies,
    dailyStrip: [],
  }
}

export const runsOf = (n: number, from = 0): GalaxyRun[] => Array.from({ length: n }, (_, i) => ({ row: row(from + i), visible: true }))
