/**
 * A made-up run in the shape the log readers build, for this package's tests, the server's
 * tests and the server's sample upload. Nothing in it comes from a log.
 */

import type { CostEstimate, RunRecord, Session, Step, SubAgent, ToolCategory, UsageMeasurement } from 'agent-logs'
import { absPath, dollars, duration, instant, mins, projectId, runId, secs, sessionId, sourceId, stepId } from 'agent-logs'

export const STARTED_AT = Date.parse('2026-11-20T16:39:00.000Z')
const WALL = 72 * 60_000
const PRICES = '2026-12-11'

/** What each free-text field of the run says, given the field's name. */
export type Say = (field: string) => string

/** Names a run can hold that are not on the shared lists. */
export interface PrivateNames {
  readonly mcpTool: string
  readonly otherTool: string
  readonly model: string
}

const NAMES: PrivateNames = {
  mcpTool: 'mcp__example-app-db__query',
  otherTool: 'example_app_deploy',
  model: 'example-app-local-7b',
}

const usage = (input: number, output: number, cacheRead: number, cacheWrite: number): UsageMeasurement => ({
  kind: 'measured',
  tokens: {
    inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead,
    cacheWrite5mTokens: cacheWrite, cacheWrite1hTokens: 0,
  },
})
const priced = (amount: number): CostEstimate => ({ kind: 'priced', dollars: dollars(amount), priceTableVersion: PRICES })

/** Numbers that look random and are the same each time. */
function numbers(seed: number): () => number {
  let n = seed
  return () => {
    n = (n * 48_271) % 2_147_483_647
    return n / 2_147_483_647
  }
}

const KINDS: readonly (readonly [string, ToolCategory, number, number])[] = [
  // tool, category, share of the steps, usual seconds
  ['Read', 'Read', 0.26, 0.4],
  ['Grep', 'Read', 0.1, 0.7],
  ['Bash', 'Command', 0.24, 14],
  ['Edit', 'Edit', 0.26, 0.5],
  ['Write', 'Edit', 0.05, 0.4],
  ['WebFetch', 'Web', 0.05, 5],
  ['MCP', 'Other', 0.04, 2],
]

/** Stretches when the main agent works, in minutes. The gaps are two waits and an idle gap. */
const BUSY = [[0.2, 21], [22.3, 34.5], [53, 66], [66.6, 71.8]] as const

export function madeUpRun(say: Say = (field) => `Example ${field}`, names: PrivateNames = NAMES): RunRecord {
  const next = numbers(7)
  const root = sessionId(say('session id'))
  const run = runId(say('run id'))
  const project = projectId(say('project id'))
  const source = sourceId(say('source id'))
  const cwd = absPath(`/home/dev/projects/${say('folder')}`)
  const at = (minutes: number): number => STARTED_AT + Math.round(minutes * 60_000)

  let count = 0
  const step = (session: Session['id'], startedAt: number, room: number): Step => {
    count += 1
    const pick = next()
    let sum = 0
    const kind = KINDS.find(([, , share]) => (sum += share) > pick) ?? (['Bash', 'Command', 0, 14] as const)
    const [tool, category, , usual] = kind
    const ms = Math.min(room, Math.round(usual * 1000 * (0.3 + 3 * next() ** 3)))
    const base = {
      id: stepId(`${say('step id')} ${String(count)}`),
      callId: say('call id'),
      apiCallId: say('api call id'),
      sessionId: session,
      sequenceIndex: count,
      rawToolName: tool === 'MCP' ? (count % 2 === 0 ? names.mcpTool : names.otherTool) : tool,
      startedAt: instant(startedAt),
      endedAt: instant(startedAt + ms),
      duration: duration(ms),
      isError: category === 'Command' && next() < 0.12,
      filesTouched: [absPath(`${cwd}/${say('file')}`)],
      summary: say('step summary'),
      outputPreview: say('output'),
      tokenShare: usage(100, 20, 4_000, 300),
      tokenShareTotal: 4_420,
      costShare: priced(0.01),
    }
    switch (category) {
      case 'Command': return { ...base, category, command: say('command') }
      case 'Edit': return { ...base, category, diffStats: { added: 4, removed: 1 }, diffPreview: say('diff') }
      case 'Web': return { ...base, category, queryOrUrl: say('link') }
      case 'Agent': return { ...base, category, spawnedSessionId: null }
      case 'Read':
      case 'Other': return { ...base, category }
    }
  }
  const work = (session: Session['id'], from: number, to: number, pause: number): Step[] => {
    const steps: Step[] = []
    let t = at(from)
    while (t < at(to)) {
      const made = step(session, t, at(to) - t)
      steps.push(made)
      t += (made.duration ?? 0) + Math.round(pause * 1000 * (0.4 + 1.6 * next()))
    }
    return steps
  }

  const subAgents = ([[6, 19.5, 3], [6.1, 14, 2], [54, 64, 3]] as const).map(([from, to, share], i): SubAgent => ({
    id: sessionId(`${say('sub-agent id')} ${String(i)}`),
    parentRunId: run,
    parentSessionId: root,
    spawnStepId: null,
    agentType: say('agent type'),
    depth: 1,
    startedAt: instant(at(from)),
    endedAt: instant(at(to)),
    stepCount: 0,
    blocking: i < 2,
    lane: i + 1,
    tokens: usage(9_000 * share, 4_100 * share, 210_000 * share, 18_000 * share),
    costEstimate: priced(0.137 * share),
  }))

  const spawns = subAgents.map((agent): Step => {
    const made = step(root, agent.startedAt - 1_500, 1_400)
    return { ...made, rawToolName: 'Task', category: 'Agent', isError: false, spawnedSessionId: agent.id }
  })
  const steps = [
    ...spawns,
    ...BUSY.flatMap(([from, to]) => work(root, from, to, 15)),
    ...work(subAgents[0]?.id ?? root, 6.1, 19.3, 24),
    ...work(subAgents[1]?.id ?? root, 6.2, 13.8, 30),
    ...work(subAgents[2]?.id ?? root, 54.1, 63.8, 20),
  ].sort((a, b) => a.startedAt - b.startedAt || a.sequenceIndex - b.sequenceIndex)

  const models = [{ model: 'claude-sonnet-5-5', calls: 180 }, { model: 'claude-haiku-5-5', calls: 41 }, { model: names.model, calls: 2 }]
  const tokens = usage(214_000, 96_400, 5_830_000, 402_000)
  const costEstimate: CostEstimate = {
    kind: 'unpriced', priceTableVersion: PRICES, unpricedModels: [names.model], why: say('price reason'),
    partialDollars: dollars(3.0471239), pricedRunCount: 3, totalRunCount: 4,
  }
  const rootSession: Session = {
    id: root, runner: 'claude_code', sourceId: source, logFilePath: absPath(`${cwd}/${say('log file')}`),
    parentSessionId: null, cwd, projectId: project, startedAt: instant(STARTED_AT), endedAt: instant(STARTED_AT + WALL),
    title: say('session title'), models, primaryModel: 'claude-sonnet-5-5', ownTokens: tokens,
    ownCostEstimate: costEstimate, isCompactCount: 0, syntheticRowCount: 0, entrypoint: say('entry point'),
  }
  const wait = (from: number, length: number, i: number) => ({
    id: `${say('wait id')} ${String(i)}`, runId: run, turnId: say('turn id'),
    startedAt: instant(at(from)), endedAt: instant(at(from + length)), duration: mins(1),
  })
  return {
    run: {
      id: run, rootSession, projectId: project, sourceId: source, sourceLabel: say('source label'), runner: 'claude_code',
      title: say('run title'), primaryModel: 'claude-sonnet-5-5', models,
      startedAt: instant(STARTED_AT), endedAt: instant(STARTED_AT + WALL),
      wallDuration: duration(WALL), activeDuration: mins(51), turnCount: 3, stepCount: steps.length, subAgentCount: 3,
      waitCount: 2, totalWaitDuration: secs(108), tokens, tokensTotal: 6_542_400, costEstimate,
      toolCounts: { Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 },
      filesTouched: [absPath(`${cwd}/${say('file')}`)],
    },
    subAgents,
    subAgentGroups: [],
    turns: [{
      id: say('turn id'), sessionId: root, index: 0, startedAt: instant(at(0)), endedAt: instant(at(30)),
      previewText: say('prompt'), assistantReplyText: say('reply'),
    }],
    steps,
    waits: [{ ...wait(21.1, 1.2, 0), duration: secs(72) }, { ...wait(66, 0.6, 1), duration: secs(36) }],
    idleGaps: [{
      id: say('gap id'), runId: run, startedAt: instant(at(34.6)), endedAt: instant(at(52.9)),
      duration: duration(Math.round(18.3 * 60_000)), includesWait: false,
    }],
    limitStops: { stops: [{ sessionId: root, at: instant(at(40)), kind: 'rate_limit' }], unknown: say('limit note') },
  }
}

/** Text that must never leave the machine: keys, addresses, paths, code and private names. */
export const SECRETS = [
  'sk-ant-api03-EXAMPLEKEYEXAMPLEKEY',
  'ghp_EXAMPLETOKENEXAMPLETOKEN',
  'dana@example.com',
  '/home/dana/projects/quiet-harbor',
  'C:\\Users\\dana\\quiet-harbor',
  'const secret = "open sesame"',
  'quiet-harbor',
  'harbor_ledger',
  'https://quiet-harbor.example.com/login',
  '<script>alert(1)</script>',
] as const

/** The made-up run with every secret in every text field, each marked with the field's name. */
export function plantedRun(): { readonly record: RunRecord; readonly fields: ReadonlySet<string> } {
  const fields = new Set<string>()
  const record = madeUpRun(
    (field) => {
      fields.add(field)
      return `PLANTED ${field} ${SECRETS.join(' ')}`
    },
    { mcpTool: 'mcp__harbor_ledger__read', otherTool: 'quiet-harbor-deploy', model: 'quiet-harbor-7b' },
  )
  return { record, fields }
}
