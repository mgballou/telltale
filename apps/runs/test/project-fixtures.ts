// Fictional runs and projects for the project view and trend tests. No real log, name or figure.

import { absPath, dollars, duration, instant, PRICES_VERSION, projectId, runId, sourceId } from 'agent-logs'
import type { CostEstimate, Project, ScanIndexEntry, ToolCategory } from 'agent-logs'

export const HOUR = 3_600_000
export const DAY = 24 * HOUR

export const priced = (n: number): CostEstimate => ({ kind: 'priced', dollars: dollars(n), priceTableVersion: PRICES_VERSION })
export const NO_RATE: CostEstimate = {
  kind: 'unpriced',
  priceTableVersion: PRICES_VERSION,
  unpricedModels: ['made-up-model'],
  why: 'no published rate for made-up-model',
}
export const NO_USAGE: CostEstimate = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'no token usage to price' }

export const WEB = projectId('/home/dev/projects/web-app')
export const BILLING = projectId('/home/dev/projects/billing-api')
export const UNASSIGNED = projectId('unassigned')

export const tools = (more: Partial<Record<ToolCategory, number>> = {}): Record<ToolCategory, number> => ({
  Read: 0,
  Command: 0,
  Edit: 0,
  Web: 0,
  Agent: 0,
  Other: 0,
  ...more,
})

let next = 0
export function entry(at: string | number, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry {
  next += 1
  const start = instant(typeof at === 'number' ? at : Date.parse(at))
  return {
    runId: runId(`00000000-0000-4000-8000-${String(next).padStart(12, '0')}`),
    sourceId: sourceId('src-a'),
    sourceLabel: 'dana-mbp',
    projectId: WEB,
    projectName: 'web-app',
    runner: 'claude_code',
    rootFilePath: absPath(`/home/dev/.claude/projects/web-app/run-${String(next)}.jsonl`),
    fileFingerprints: [],
    title: 'Add a retry to the upload step of the nightly job',
    primaryModel: 'claude-opus-5',
    models: [],
    startedAt: start,
    endedAt: instant(Number(start) + 60_000),
    wallDuration: duration(60_000),
    activeDuration: duration(30_000),
    stepCount: 1,
    subAgentCount: 0,
    turnCount: 1,
    waitCount: 0,
    totalWaitDuration: duration(0),
    toolCounts: tools({ Read: 1 }),
    tokens: { kind: 'measured', tokens: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } },
    tokensByModel: [],
    tokensBySession: [[]],
    tokensTotal: 1000,
    costEstimate: priced(1),
    filesTouched: [],
    toolsUsed: ['Read'],
    ...more,
  }
}

export const unmeasured = (at: string | number, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry =>
  entry(at, { tokens: { kind: 'unmeasured', why: 'no token usage in log' }, tokensTotal: 0, costEstimate: NO_USAGE, ...more })

export const project = (id: typeof WEB, name: string): Project => ({ id, name, repoRoot: null, worktreePaths: [], galaxyCenter: { x: 0, y: 0 }, galaxyRadius: 10 })
export const PROJECTS = [project(WEB, 'web-app'), project(BILLING, 'billing-api'), project(UNASSIGNED, 'unassigned')]

export const billing = (at: string | number, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry => entry(at, { projectId: BILLING, projectName: 'billing-api', ...more })
