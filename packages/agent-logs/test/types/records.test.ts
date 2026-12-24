import { describe, expect, expectTypeOf, it } from 'vitest'

import type {
  AbsPath,
  CostEstimate,
  DiffStats,
  Duration,
  FileFingerprint,
  IdleGap,
  Instant,
  LogFile,
  ModelCount,
  ModelTokens,
  PlanWindowReading,
  Project,
  ProjectId,
  Run,
  RunId,
  RunnerUsageReading,
  ScanIndexEntry,
  Session,
  SessionId,
  Source,
  SourceId,
  Step,
  StepBase,
  StepId,
  StoragePolicy,
  SubAgent,
  TokenSums,
  ToolCategory,
  Turn,
  UsageMeasurement,
  Wait,
} from '../../src/index.js'
import {
  absPath,
  dollars,
  duration,
  instant,
  NO_USAGE,
  PRICES_VERSION,
  projectId,
  runId,
  sessionId,
  sourceId,
  spentShare,
  stepId,
  TOOL_CATEGORIES,
} from '../../src/index.js'

const SOURCE: SourceId = sourceId('src-01')
const PROJECT: ProjectId = projectId('proj-01')
const SESSION: SessionId = sessionId('00000000-0000-4000-8000-000000000001')
const RUN: RunId = runId(`claude_code:${SESSION}`)
const STEP: StepId = stepId(`${SESSION}:toolu_0000000000001`)
const ROOT_PATH: AbsPath = absPath('/home/dev/projects/example-app')
const LOG_PATH: AbsPath = absPath(
  '/home/dev/.claude/projects/-home-dev-projects-example-app/00000000-0000-4000-8000-000000000001.jsonl',
)
const START: Instant = instant(1_789_000_000_000)
const END: Instant = instant(1_789_000_060_000)
const SPAN: Duration = duration(60_000)

const MEASURED_USAGE: UsageMeasurement = {
  kind: 'measured',
  tokens: {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 1_000,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 200,
  },
}

const UNMEASURED_USAGE: UsageMeasurement = {
  kind: 'unmeasured',
  why: 'token usage missing in log',
}

const PRICED_ESTIMATE: CostEstimate = {
  kind: 'priced',
  dollars: dollars(0.40),
  priceTableVersion: PRICES_VERSION,
}

const MIXED_UNPRICED_ESTIMATE: CostEstimate = {
  kind: 'unpriced',
  priceTableVersion: PRICES_VERSION,
  unpricedModels: ['unknown-model-x'],
  why: 'no published rate for unknown-model-x',
  partialDollars: dollars(1.25),
  pricedRunCount: 2,
  totalRunCount: 3,
}

const UNMEASURED_ESTIMATE: CostEstimate = {
  kind: 'unmeasured',
  priceTableVersion: PRICES_VERSION,
  why: 'token usage missing in log',
}

const STEP_BASE: StepBase = {
  id: STEP,
  callId: 'toolu_0000000000001',
  apiCallId: 'msg_0000000000001',
  sessionId: SESSION,
  sequenceIndex: 1,
  rawToolName: 'Read',
  startedAt: START,
  endedAt: END,
  duration: SPAN,
  isError: false,
  filesTouched: [ROOT_PATH],
  summary: 'read README.md',
  tokenShare: MEASURED_USAGE,
  tokenShareTotal: 1_350,
  costShare: PRICED_ESTIMATE,
}

describe('branded identifier safety', () => {
  it('prevents passing RunId where SessionId is expected and vice versa', () => {
    const acceptSession = (id: SessionId): SessionId => id
    const acceptRun = (id: RunId): RunId => id
    const acceptSource = (id: SourceId): SourceId => id
    const acceptProject = (id: ProjectId): ProjectId => id
    const acceptStep = (id: StepId): StepId => id
    const acceptInstant = (t: Instant): Instant => t

    // @ts-expect-error RunId cannot be passed as a SessionId.
    const badSession: SessionId = acceptSession(RUN)
    // @ts-expect-error SessionId cannot be passed as a RunId.
    const badRun: RunId = acceptRun(SESSION)
    // @ts-expect-error ProjectId cannot be passed as a SourceId.
    const badSource: SourceId = acceptSource(PROJECT)
    // @ts-expect-error StepId cannot be passed as a ProjectId.
    const badProject: ProjectId = acceptProject(STEP)
    // @ts-expect-error SessionId cannot be passed as a StepId.
    const badStep: StepId = acceptStep(SESSION)
    // @ts-expect-error Duration cannot be passed as an Instant.
    const badInstant: Instant = acceptInstant(SPAN)

    expect(badSession).toBe(RUN)
    expect(badRun).toBe(SESSION)
    expect(badSource).toBe(PROJECT)
    expect(badProject).toBe(STEP)
    expect(badStep).toBe(SESSION)
    expect(badInstant).toBe(SPAN)
  })
})

describe('Step discriminated union', () => {
  it('supports exhaustive switching over Step["category"]', () => {
    const describeStep = (step: Step): string => {
      switch (step.category) {
        case 'Read':
          return step.summary
        case 'Command':
          return step.command
        case 'Edit':
          return `+${String(step.diffStats.added)} -${String(step.diffStats.removed)}`
        case 'Web':
          return step.queryOrUrl ?? step.rawToolName
        case 'Agent':
          return step.spawnedSessionId ?? 'unmatched'
        case 'Other':
          return step.rawToolName
        default: {
          const exhaustive: never = step
          return exhaustive
        }
      }
    }

    const readStep: Step = { ...STEP_BASE, category: 'Read' }
    const cmdStep: Step = { ...STEP_BASE, category: 'Command', command: 'pnpm test' }
    const editStats: DiffStats = { added: 10, removed: 2 }
    const editStep: Step = {
      ...STEP_BASE,
      category: 'Edit',
      diffStats: editStats,
      diffPreview: '+line',
    }
    const webStep: Step = { ...STEP_BASE, category: 'Web', queryOrUrl: 'https://example.com' }
    const agentStep: Step = { ...STEP_BASE, category: 'Agent', spawnedSessionId: SESSION }
    const otherStep: Step = { ...STEP_BASE, category: 'Other' }

    expect(describeStep(readStep)).toBe('read README.md')
    expect(describeStep(cmdStep)).toBe('pnpm test')
    expect(describeStep(editStep)).toBe('+10 -2')
    expect(describeStep(webStep)).toBe('https://example.com')
    expect(describeStep(agentStep)).toBe(SESSION)
    expect(describeStep(otherStep)).toBe('Read')
    expect(TOOL_CATEGORIES).toEqual(['Read', 'Command', 'Edit', 'Web', 'Agent', 'Other'])
  })

  it('enforces exactOptionalPropertyTypes on optional preview fields and supports OmitEach', () => {
    type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
    type StepRow = OmitEach<Step, 'outputPreview' | 'diffPreview'>
    type HasOutputPreview = 'outputPreview' extends keyof StepRow ? true : false
    type HasDiffPreview = 'diffPreview' extends keyof StepRow ? true : false

    const row: StepRow = { ...STEP_BASE, category: 'Read' }
    expect(row.category).toBe('Read')
    expectTypeOf<HasOutputPreview>().toEqualTypeOf<false>()
    expectTypeOf<HasDiffPreview>().toEqualTypeOf<false>()

    // @ts-expect-error Optional outputPreview must be omitted, never undefined.
    const invalidStep: Step = { ...STEP_BASE, category: 'Read', outputPreview: undefined }
    expect(invalidStep.category).toBe('Read')

    // @ts-expect-error StepRow omits outputPreview.
    const leakedRow: StepRow = { ...STEP_BASE, category: 'Read', outputPreview: 'hi' }
    expect(leakedRow.category).toBe('Read')
  })
})

describe('UsageMeasurement and CostEstimate', () => {
  it('prevents reading a token number from an unmeasured UsageMeasurement', () => {
    expectTypeOf(MEASURED_USAGE).toExtend<UsageMeasurement>()
    expectTypeOf(UNMEASURED_USAGE).toExtend<UsageMeasurement>()

    type UnmeasuredUsage = Extract<UsageMeasurement, { readonly kind: 'unmeasured' }>
    type HasTokens = 'tokens' extends keyof UnmeasuredUsage ? true : false
    expectTypeOf<HasTokens>().toEqualTypeOf<false>()
    expectTypeOf<keyof UnmeasuredUsage>().toEqualTypeOf<'kind' | 'why'>()

    const invalidUnmeasured: UnmeasuredUsage = {
      kind: 'unmeasured',
      why: 'legacy log without token block',
      // @ts-expect-error An unmeasured UsageMeasurement cannot carry tokens.
      tokens: NO_USAGE,
    }
    expect(invalidUnmeasured.kind).toBe('unmeasured')

    const totalTokens = (usage: UsageMeasurement): number | null => {
      switch (usage.kind) {
        case 'measured': {
          const t: TokenSums = usage.tokens
          return (
            t.inputTokens +
            t.outputTokens +
            t.cacheReadTokens +
            t.cacheWrite5mTokens +
            t.cacheWrite1hTokens
          )
        }
        case 'unmeasured':
          return null
        default: {
          const exhaustive: never = usage
          return exhaustive
        }
      }
    }

    expect(totalTokens(MEASURED_USAGE)).toBe(1_350)
    expect(totalTokens(UNMEASURED_USAGE)).toBeNull()
  })

  it('supports exhaustive switching over CostEstimate["kind"]', () => {
    const formatCost = (estimate: CostEstimate): string => {
      switch (estimate.kind) {
        case 'priced':
          return `$${estimate.dollars.toFixed(2)}`
        case 'unpriced':
          return estimate.partialDollars !== undefined
            ? `$${estimate.partialDollars.toFixed(2)}+ (${String((estimate.totalRunCount ?? 0) - (estimate.pricedRunCount ?? 0))} unpriced)`
            : `unpriced (${estimate.unpricedModels.join(', ')})`
        case 'unmeasured':
          return `unmeasured: ${estimate.why}`
        default: {
          const exhaustive: never = estimate
          return exhaustive
        }
      }
    }

    expect(formatCost(PRICED_ESTIMATE)).toBe('$0.40')
    expect(formatCost(MIXED_UNPRICED_ESTIMATE)).toBe('$1.25+ (1 unpriced)')
    expect(formatCost(UNMEASURED_ESTIMATE)).toBe('unmeasured: token usage missing in log')

    type UnpricedEstimate = Extract<CostEstimate, { readonly kind: 'unpriced' }>
    type UnpricedHasDollars = 'dollars' extends keyof UnpricedEstimate ? true : false
    type UnmeasuredHasDollars =
      'dollars' extends keyof Extract<CostEstimate, { readonly kind: 'unmeasured' }> ? true : false
    expectTypeOf<UnpricedHasDollars>().toEqualTypeOf<false>()
    expectTypeOf<UnmeasuredHasDollars>().toEqualTypeOf<false>()

    const invalidUnpricedWithDollars: UnpricedEstimate = {
      ...MIXED_UNPRICED_ESTIMATE,
      // @ts-expect-error An unpriced CostEstimate cannot carry a dollars field.
      dollars: dollars(0),
    }
    expect(invalidUnpricedWithDollars.kind).toBe('unpriced')

    // @ts-expect-error Optional partialDollars must be omitted, never undefined.
    const invalidMixed: CostEstimate = {
      kind: 'unpriced',
      priceTableVersion: PRICES_VERSION,
      unpricedModels: ['unknown-model-x'],
      why: 'no published rate',
      partialDollars: undefined,
    }
    expect(invalidMixed.kind).toBe('unpriced')
  })
})

describe('PlanWindowReading', () => {
  it('specializes RunnerUsageReading with unit percent, windowMinutes, and live', () => {
    const reading: PlanWindowReading = {
      sourceId: SOURCE,
      runner: 'codex',
      unit: 'percent',
      window: '5h',
      windowMinutes: 300,
      used: spentShare(42),
      remaining: 58,
      resetAt: END,
      readAt: START,
      source: 'session JSONL rate_limits',
      live: true,
      unavailableReason: null,
    }

    expectTypeOf(reading).toExtend<RunnerUsageReading>()
    expect(reading.live).toBe(true)

    const invalidUnit: PlanWindowReading = {
      ...reading,
      // @ts-expect-error PlanWindowReading fixes unit to 'percent'.
      unit: 'dollars',
    }
    expect(invalidUnit.unit).toBe('dollars')

    // @ts-expect-error An available PlanWindowReading cannot carry used: null.
    const invalidAvailable: PlanWindowReading = {
      ...reading,
      used: null,
    }
    expect(invalidAvailable.used).toBeNull()
  })
})

describe('data-model record structures', () => {
  it('constructs every record type named by the API', () => {
    const source: Source = {
      id: SOURCE,
      label: 'dev-box',
      runner: 'claude_code',
      rootPath: ROOT_PATH,
      fileCount: 1,
      totalBytes: 1024,
      minStartedAt: START,
      maxEndedAt: END,
      lastScannedAt: END,
      malformedLineCount: 0,
      unreadableFileCount: 0,
      unknownEventCount: 0,
      hasRecoveredHistory: false,
      status: 'ok',
      hasPlanWindow: true,
    }

    const logFile: LogFile = {
      path: LOG_PATH,
      sourceId: SOURCE,
      runner: 'claude_code',
      sizeBytes: 1024,
      mtimeMs: END,
      byteOffset: 1024,
      isSubAgentFile: false,
      cwds: [],
      hasUnreadCwd: false,
      metaBytes: 0,
      metaMtimeMs: null,
      metaDigest: null,
      copyDigest: null,
      scanDigest: null,
      malformedLineCount: 0,
      unknownEventCount: 0,
      cachedAt: END,
    }

    const project: Project = {
      id: PROJECT,
      name: 'example-app',
      repoRoot: ROOT_PATH,
      worktreePaths: [ROOT_PATH],
      galaxyCenter: { x: 0, y: 0 },
      galaxyRadius: 95,
    }

    const storagePolicy: StoragePolicy = {
      keepCopy: false,
      excludePatterns: ['client-work'],
      estimatedCopyBytes: 1024,
      storedCopyBytes: 0,
    }

    const modelCount: ModelCount = { model: 'claude-opus-5-5', calls: 3 }
    const modelTokens: ModelTokens = { model: 'claude-opus-5-5', tokens: NO_USAGE }

    const session: Session = {
      id: SESSION,
      runner: 'claude_code',
      sourceId: SOURCE,
      logFilePath: LOG_PATH,
      parentSessionId: null,
      cwd: ROOT_PATH,
      projectId: PROJECT,
      startedAt: START,
      endedAt: END,
      title: 'Fix the failing test',
      models: [modelCount],
      primaryModel: 'claude-opus-5-5',
      ownTokens: MEASURED_USAGE,
      ownCostEstimate: PRICED_ESTIMATE,
      isCompactCount: 0,
      syntheticRowCount: 0,
      entrypoint: 'sdk-cli',
    }

    const toolCounts: Readonly<Record<ToolCategory, number>> = {
      Read: 1,
      Command: 0,
      Edit: 0,
      Web: 0,
      Agent: 0,
      Other: 0,
    }

    const run: Run = {
      id: RUN,
      rootSession: session,
      projectId: PROJECT,
      sourceId: SOURCE,
      sourceLabel: source.label,
      runner: 'claude_code',
      title: session.title,
      primaryModel: session.primaryModel,
      models: [modelCount],
      startedAt: START,
      endedAt: END,
      wallDuration: SPAN,
      activeDuration: SPAN,
      turnCount: 1,
      stepCount: 1,
      subAgentCount: 0,
      waitCount: 0,
      totalWaitDuration: duration(0),
      tokens: MEASURED_USAGE,
      tokensTotal: 1_350,
      costEstimate: PRICED_ESTIMATE,
      toolCounts,
      filesTouched: [ROOT_PATH],
    }

    const subAgent: SubAgent = {
      id: sessionId('agent-a00000000000001'),
      parentRunId: RUN,
      parentSessionId: SESSION,
      spawnStepId: STEP,
      agentType: 'Explore',
      depth: 1,
      startedAt: START,
      endedAt: END,
      stepCount: 1,
      blocking: true,
      lane: -1,
      tokens: MEASURED_USAGE,
      costEstimate: PRICED_ESTIMATE,
    }

    const turn: Turn = {
      id: '00000000-0000-4000-8000-000000000010',
      sessionId: SESSION,
      index: 1,
      startedAt: START,
      endedAt: END,
      previewText: 'Fix the failing test',
      assistantReplyText: 'Fixed.',
    }

    const wait: Wait = {
      id: `${RUN}:wait:2`,
      runId: RUN,
      turnId: turn.id,
      startedAt: START,
      endedAt: END,
      duration: SPAN,
    }

    const idleGap: IdleGap = {
      id: `${RUN}:idle:0`,
      runId: RUN,
      startedAt: START,
      endedAt: END,
      duration: SPAN,
      includesWait: false,
    }

    const fingerprint: FileFingerprint = {
      path: LOG_PATH,
      mtimeMs: END,
      sizeBytes: 1024,
      byteOffset: 1024,
    }

    const entry: ScanIndexEntry = {
      runId: RUN,
      sourceId: SOURCE,
      sourceLabel: source.label,
      projectId: PROJECT,
      projectName: project.name,
      runner: 'claude_code',
      rootFilePath: LOG_PATH,
      fileFingerprints: [fingerprint],
      title: run.title,
      primaryModel: run.primaryModel,
      models: run.models,
      startedAt: START,
      endedAt: END,
      wallDuration: SPAN,
      activeDuration: SPAN,
      stepCount: 1,
      subAgentCount: 0,
      turnCount: 1,
      waitCount: 0,
      totalWaitDuration: duration(0),
      toolCounts,
      tokens: MEASURED_USAGE,
      tokensByModel: [modelTokens],
      tokensBySession: [[modelTokens]],
      tokensTotal: 1_350,
      costEstimate: PRICED_ESTIMATE,
      filesTouched: [ROOT_PATH],
      toolsUsed: ['Read'],
    }

    expect(entry.tokensByModel).toHaveLength(1)
    expect(logFile.runner).toBe('claude_code')
    expect(storagePolicy.keepCopy).toBe(false)
    expect(subAgent.depth).toBe(1)
    expect(wait.duration).toBe(SPAN)
    expect(idleGap.includesWait).toBe(false)
    expect(absPath(LOG_PATH)).toBe(LOG_PATH)
  })
})
