// The app's internal API: every call the UI makes to the reader, with its params, replies and
// events. `readerClient` is built in `client.ts`, and `NoParams` is written as the
// `Readonly<Record<string, never>>` the lint asks for.

import type {
  AbsPath,
  Brand,
  CostBreakdown,
  CostEstimate,
  Duration,
  FileAccessError,
  FileProblemReport,
  IdleGap,
  Instant,
  LimitStops,
  Project,
  ProjectId,
  Run,
  RunId,
  ScanIndexEntry,
  ScanProgress,
  SessionId,
  Source,
  SourceId,
  Step,
  StepId,
  StoragePolicy,
  SubAgent,
  SubAgentGroup,
  ToolCategory,
  Turn,
  UsageMeasurement,
  Wait,
} from 'agent-logs'

import type { DeliveryList, DeliveryListRequest, DeliveryView, DeliveryViewRequest } from './delivery-types.js'

export interface ReaderCalls {
  getIndexView:     { params: IndexViewRequest;     result: IndexView }
  search:           { params: SearchRequest;        result: SearchResult }
  getProjectView:   { params: ProjectViewRequest;   result: ProjectView }
  getProjectTrends: { params: ProjectTrendsRequest; result: ProjectTrends }
  getDeliveryView:  { params: DeliveryViewRequest;  result: DeliveryView }
  getDeliveryList:  { params: DeliveryListRequest;  result: DeliveryList }
  getRecordView:    { params: RecordViewRequest;    result: RecordView }
  getRecordSteps:   { params: RecordStepsRequest;   result: StepPage }
  getStepDetail:    { params: StepDetailRequest;    result: Step }
  getShareSummary:  { params: RecordViewRequest;    result: ShareBody }
  getCompareView:   { params: CompareViewRequest;   result: CompareView }
  getSourcesView:   { params: NoParams;             result: SourcesView }
  addSource:        { params: AddSourceRequest;     result: AddSourceResult }
  relabelSource:    { params: RelabelSourceRequest; result: Source }
  removeSource:     { params: RemoveSourceRequest;  result: RemoveSourceResult }
  rescanSources:    { params: RescanRequest;        result: ScanTicket }
  cancelScan:       { params: CancelScanRequest;    result: { readonly cancelled: boolean } }
  getScanStatus:    { params: NoParams;             result: ScanStatus | null }
  previewStoragePolicy: { params: StoragePolicyPreviewRequest; result: StoragePolicyPreview }
  setStoragePolicy: { params: StoragePolicyRequest; result: StoragePolicy }
}
export type CallName = keyof ReaderCalls
export type NoParams = Readonly<Record<string, never>>

/* ---- the wire ---- */
export interface CallMessage<N extends CallName = CallName> {
  readonly id: number                                  // unique per client session
  readonly call: N
  readonly params: ReaderCalls[N]['params']
}
export interface CancelMessage { readonly id: number; readonly cancel: true }
export type ReplyMessage<N extends CallName = CallName> =
  | { readonly id: number; readonly ok: true; readonly result: ReaderCalls[N]['result']; readonly meta: ReplyMeta }
  | { readonly id: number; readonly ok: false; readonly error: ApiError }
export interface EventMessage { readonly event: ReaderEvent }

export interface ReplyMeta {
  readonly indexVersion: number     // goes up by one each time the scan index changes
  readonly scanning: boolean        // true: the answer covers only what is indexed so far
  readonly elapsed: Duration        // reader time, for the event budgets
}

export interface Transport {
  send(message: CallMessage | CancelMessage): void
  onMessage(handler: (message: ReplyMessage | EventMessage) => void): () => void
}

/* ---- what the UI sees ---- */
export type Reply<T> =
  | { readonly ok: true; readonly value: T; readonly meta: ReplyMeta }
  | { readonly ok: false; readonly error: ApiError }

export type ReaderClient = {
  readonly [N in CallName]: (
    params: ReaderCalls[N]['params'],
    options?: { readonly signal?: AbortSignal },     // abort sends a CancelMessage
  ) => Promise<Reply<ReaderCalls[N]['result']>>
} & {
  subscribe(handler: (event: ReaderEvent) => void): () => void
}

export type TimeRangeKey = '24h' | '7d' | '30d' | 'all'
/** Half-open on the wire: start <= t < end. DateRange shows end − 1 day as its last day. */
export interface DateRangeValue { readonly start: Instant; readonly end: Instant }

/** Every query that buckets by day or filters by range carries these. */
export interface QueryScope {
  readonly asOf: Instant               // the UI's clock; a query never reads the reader's clock
  readonly timeZone: string            // IANA name. Days are local days; weeks start on Monday.
  readonly hiddenSourceLabels: readonly string[]  // unchecked rail labels; [] shows every source
  readonly filters: readonly IndexFilter[]        // ⌘K filter chips; [] for none
}

export interface IndexFilter {
  readonly kind: 'project' | 'model' | 'source' | 'tool' | 'file'
  readonly value: string               // ProjectId, model family, Source.label, rawToolName or AbsPath
}

/** One run as the index screens need it: a ScanIndexEntry without the per-file
 *  and per-tool lists, which would make a 10,000-run reply tens of megabytes, and
 *  without the per-session tokens only a reprice reads. Carry the unmeasured reason
 *  so the galaxy can distinguish missing tokens from a measured zero. */
export type IndexRow = Omit<ScanIndexEntry, 'fileFingerprints' | 'filesTouched' | 'toolsUsed' | 'tokens' | 'models' | 'tokensBySession' | 'costBreakdown'> & {
  readonly unmeasuredTokens?: Extract<ScanIndexEntry['tokens'], { kind: 'unmeasured' }>
}

/** A run `search` lists, without the log path or the galaxy tooltip's usage reason. */
export type SearchRow = Omit<IndexRow, 'rootFilePath' | 'unmeasuredTokens'>

/** A run on a galaxy, shown or faded. Hidden runs ship too, so a filter fades them in place. */
export interface GalaxyRun { readonly row: IndexRow; readonly visible: boolean }

export interface ModelShare {
  readonly family: string               // modelFamilyOf(primaryModel), e.g. 'claude-opus'
  readonly models: readonly string[]    // the model ids folded into it
  readonly runCount: number
  readonly sharePercent: number         // 0..100 of the runs in scope
}

export interface ToolShare {
  readonly category: ToolCategory
  readonly count: number                // steps, from ScanIndexEntry.toolCounts
  readonly sharePercent: number
}
export interface IndexViewRequest extends QueryScope {
  readonly range: TimeRangeKey
  readonly brush: DateRangeValue | null          // TimeStrip brush inside the range; null = all of it
}

export interface IndexView {
  readonly range: TimeRangeKey
  readonly window: DateRangeValue                // the range resolved to dates, for "Oct 23 to Nov 21, 2026"
  readonly brushRange: DateRangeValue | null
  readonly visibleCostEstimate: CostEstimate     // sumCostEstimates over visible runs
  readonly visibleTokens: number
  // no visiblePlanWindow: no screen shows plan %; later
  readonly modelBuckets: readonly ModelShare[]   // visible runs, by family
  readonly sourceGroups: readonly SourceGroup[]
  readonly projectGalaxies: readonly ProjectGalaxy[]
  readonly dailyStrip: readonly DailyStripCount[]
}

export interface SourceGroup {                   // new: one per Source.label
  readonly label: string
  readonly enabled: boolean
  readonly runCount: number                      // runs in range under this label
  readonly sourceIds: readonly SourceId[]
  readonly status: Source['status']              // the worst status among its sources
}

export interface ProjectGalaxy {
  readonly project: Project                      // fixed galaxyCenter and galaxyRadius
  readonly visibleRuns: number
  readonly totalRuns: number                     // runs in range, every source
  readonly runs: readonly GalaxyRun[]            // newest first
}

export interface DailyStripCount {               // new: TimeStrip's bucket without colors or matches
  readonly date: Instant                         // local day start in timeZone
  readonly totalRuns: number
  readonly visibleRuns: number
  readonly runsByFamily: readonly { readonly family: string; readonly count: number }[]
}
export interface SearchRequest extends QueryScope {
  readonly query: string
  readonly range: TimeRangeKey
  readonly limit: number                         // rows listed under RUNS; the palette shows 5
}

export interface SearchResult {
  readonly query: string
  readonly runs: readonly SearchRow[]            // best `limit` matches: title, project name, model
  readonly matchedRunIds: readonly RunId[]       // every match, for galaxy rings
  readonly matchedByDay: readonly { readonly date: Instant; readonly count: number }[]  // for TimeStrip rings
  readonly files: readonly SearchFileHit[]       // against ScanIndexEntry.filesTouched
  readonly tools: readonly SearchToolHit[]       // against ScanIndexEntry.toolsUsed
  readonly filterSuggestions: readonly SearchFilterSuggestion[]
}

export interface SearchFileHit { readonly path: AbsPath; readonly runCount: number }
export interface SearchToolHit { readonly rawToolName: string; readonly category: ToolCategory; readonly runCount: number }
export interface SearchFilterSuggestion {
  readonly id: string
  readonly label: string                         // "project: billing-api"
  readonly kind: IndexFilter['kind']
  readonly value: string
}
export interface ProjectViewRequest extends QueryScope {
  readonly projectId: ProjectId
  readonly range: TimeRangeKey
}

export interface ProjectView {                   // `trends` has its own call
  readonly project: Project
  readonly range: TimeRangeKey
  readonly window: DateRangeValue
  readonly totals: ProjectTotals
  readonly costBreakdown?: CostBreakdown
  readonly byModel: readonly ModelShare[]
  readonly byTool: readonly ToolShare[]
  readonly runs: readonly GalaxyRun[]            // newest first; the table shows visible rows and sorts them itself
}

export interface ProjectTotals {
  readonly runCount: number
  readonly wallDuration: Duration
  readonly activeDuration: Duration
  readonly tokensTotal: number
  readonly costEstimate: CostEstimate
  // no planWindow: no screen shows plan %; later
}
export interface ProjectTrendsRequest extends QueryScope {
  readonly projectId: ProjectId
  readonly range: TimeRangeKey
  readonly granularity: 'day' | 'week'
  readonly splitBy: 'model' | 'source'
}

export interface ProjectTrends {                 // a project view's trend lines
  readonly granularity: 'day' | 'week'
  readonly splitBy: 'model' | 'source'
  readonly window: DateRangeValue
  readonly buckets: readonly TrendBucket[]       // every day or week in the window, empty ones included
}

export interface TrendBucket {
  readonly bucketStart: Instant
  readonly runCount: number
  readonly tokensTotal: number
  readonly activeDuration: Duration
  readonly costEstimate: CostEstimate
  readonly breakdown: readonly TrendSlice[]
  readonly runIds: readonly RunId[]              // lights the bucket's dots on hover
}

export interface TrendSlice {                    // one figure per chart
  readonly key: string                           // model family or Source.label
  readonly runCount: number
  readonly tokensTotal: number
  readonly activeDuration: Duration
}
export interface RecordViewRequest { readonly runId: RunId }

/** A run as it would be shared: the request's body, to show and to send as it is. */
export interface ShareBody { readonly body: string }

export interface RecordView {                    // steps come in StepPage
  readonly run: Run
  readonly project: Project                      // for the breadcrumb
  readonly playbackMode: 'short' | 'long'        // short: <= 4 h or <= 300 steps
  readonly subAgents: readonly SubAgent[]
  readonly subAgentGroups: readonly SubAgentGroup[]
  readonly waits: readonly Wait[]
  readonly idleGaps: readonly IdleGap[]
  readonly turns: readonly Turn[]
  readonly statsStrip: RecordStats
  readonly costs?: RecordCosts
  readonly failures: RecordFailures
  readonly limitStops: LimitStops                // from the runner's own error word; `unknown` when a log cannot say
  readonly firstPage: StepPage                   // the whole run when it has <= 1,000 steps
}

export interface UsageCost {
  readonly cost: CostEstimate
  readonly tokens: UsageMeasurement
}

export interface CostlyStep extends UsageCost {
  readonly id: StepId
  readonly sessionId: SessionId
  readonly startedAt: Instant
  readonly sequenceIndex: number
  readonly rawToolName: string
}

export interface RecordCosts {
  readonly breakdown: CostBreakdown
  readonly steps: readonly CostlyStep[]
  readonly otherSteps?: UsageCost
  readonly withoutSteps?: UsageCost
}

export interface RecordStats {                   // the Record page's stats strip
  readonly costEstimate: CostEstimate
  readonly stepCount: number
  readonly toolCounts: Readonly<Record<ToolCategory, number>>
  readonly toolTokens: Readonly<Record<ToolCategory, number>>
  readonly subAgentCount: number
  readonly waitCount: number
  readonly totalWaitDuration: Duration
  readonly turnCount: number
  readonly activeDuration: Duration
  readonly tokensTotal: number
}
/** The run's failed steps, each by its log's own result (`Step.isError`). */
export interface RecordFailures {
  readonly byCategory: Readonly<Record<ToolCategory, number>>
  readonly steps: readonly FailedStep[]           // every one, in the table's order
  readonly withoutResult: number                  // steps whose log holds no result: neither failed nor passed
}

export interface FailedStep {
  readonly id: StepId
  readonly sequenceIndex: number
  readonly startedAt: Instant
  readonly sessionId: SessionId
  readonly category: ToolCategory
  readonly streak: { readonly nth: number; readonly of: number } | null // the same command failing each time it ran; null for a lone failure
}

export interface RecordStepsRequest {
  readonly runId: RunId
  readonly window: DateRangeValue | null          // null = the whole run
  readonly sessionIds: readonly SessionId[] | null // null = every session; the main stream alone when groups are folded
  readonly failedOnly?: boolean                   // the failed steps alone, without waits
  readonly cursor: StepCursor | null
  readonly limit: number                          // default 1,000, at most 5,000
}

export type StepCursor = Brand<string, 'StepCursor'>   // new, opaque

/** A Step without its output and diff text, which getStepDetail returns. */
export type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never   // new
export type StepRow = OmitEach<Step, 'outputPreview' | 'diffPreview'>

export type RecordRow =                           // one row of the step table: steps and waits in time order
  | { readonly kind: 'step'; readonly step: StepRow }
  | { readonly kind: 'wait'; readonly wait: Wait }

export interface StepPage {
  readonly runId: RunId
  readonly window: DateRangeValue | null
  readonly rows: readonly RecordRow[]             // by startedAt, then sequenceIndex
  readonly totalInWindow: number
  readonly nextCursor: StepCursor | null
}
export interface StepDetailRequest { readonly runId: RunId; readonly stepId: StepId }
// result: Step, with outputPreview and diffPreview, each capped at 256 KB.
export interface CompareViewRequest extends QueryScope {
  readonly scope: ProjectId | 'all'
  readonly periodA: DateRangeValue | null         // the baseline; null: the reader takes the equal-length window just before B
  readonly periodB: DateRangeValue                // the window under study: the one picked first
}

/** One run in a period card: what the galaxy and its tooltip read. A period can hold hundreds,
 *  and the card shows nothing else about them. No log path. */
export type CompareRow = Pick<
  IndexRow,
  'runId' | 'sourceLabel' | 'projectId' | 'projectName' | 'title' | 'primaryModel' | 'startedAt' | 'wallDuration' | 'subAgentCount' | 'tokensTotal' | 'costEstimate'
>

export interface CompareView {
  readonly scope: ProjectId | 'all'
  readonly scopeProject: Project | null           // null when scope is 'all'; for the heading and breadcrumb
  readonly periodA: DateRangeValue
  readonly periodB: DateRangeValue
  readonly projects: readonly Project[]           // galaxies drawn in each period card
  readonly periodARuns: readonly CompareRow[]    // newest first
  readonly periodBRuns: readonly CompareRow[]
  readonly summaryA: PeriodSummary
  readonly summaryB: PeriodSummary
  readonly metrics: readonly CompareMetric[]      // runs, tokens, active, costEstimate, waitedOnYou
  readonly sparkWindow: DateRangeValue            // from the earlier start to the later end
  readonly modelMixA: readonly ModelShare[]
  readonly modelMixB: readonly ModelShare[]
  readonly toolMixA: readonly ToolShare[]
  readonly toolMixB: readonly ToolShare[]
}

export interface PeriodSummary {
  readonly runCount: number
  readonly tokensTotal: number
  readonly activeDuration: Duration
  readonly costEstimate: CostEstimate
  readonly waitCount: number
  readonly totalWaitDuration: Duration
}

export interface CompareMetric {
  readonly key: 'runs' | 'tokens' | 'active' | 'costEstimate' | 'waitedOnYou'
  /** The change from the baseline to the window under study: (B − A) / A × 100. null when A is zero or
   *  either side is unmeasured. waitedOnYou uses totalWaitDuration. */
  readonly deltaPercent: number | null
  /** Only waitedOnYou leaves 'neutral': less waiting is 'good', more is 'bad'. */
  readonly polarity: 'neutral' | 'good' | 'bad'
  readonly dailySparkline: readonly { readonly date: Instant; readonly value: number | null }[]  // null: unmeasured day
}
// params: NoParams
export interface SourcesView {
  readonly sourceLabelCount: number               // distinct Source.label values
  readonly sources: readonly Source[]
  /** Bytes in complete stored copies, grouped by source id. */
  readonly storedCopyBytesBySource: Readonly<Record<string, number>>
  readonly storagePolicy: StoragePolicy
}
export interface AddSourceRequest {
  readonly rootPath: AbsPath                      // from the native folder picker
  readonly label: string | null                   // null: the host name or the last path segment
}
export interface AddSourceResult { readonly source: Source; readonly scan: ScanTicket }
export interface RelabelSourceRequest { readonly sourceId: SourceId; readonly label: string }
// result: Source
export interface RemoveSourceRequest {
  readonly sourceId: SourceId
  readonly deleteStoredCopy: boolean              // the dialog's box, unticked by default
}
export interface RemoveSourceResult { readonly removedRunCount: number; readonly freedBytes: number }
export interface RescanRequest {
  readonly sourceIds: readonly SourceId[] | null  // null: every source ("Rescan all")
  readonly mode: 'incremental' | 'full'
}
export type ScanId = Brand<string, 'ScanId'>      // new
export interface ScanTicket { readonly scanId: ScanId; readonly sourceIds: readonly SourceId[] }
export interface CancelScanRequest { readonly scanId: ScanId }

export interface ScanStatus {                     // new: what a screen mounted mid-scan needs
  readonly scanId: ScanId
  readonly mode: 'incremental' | 'full'
  readonly startedAt: Instant
  readonly progress: readonly ScanProgress[]      // one per source in the scan
}
export interface StoragePolicyRequest {
  readonly keepCopy: boolean
  readonly excludePatterns: readonly string[]
  /** Required when keepCopy goes from true to false: delete what is stored, or keep it and stop adding. */
  readonly purgeStoredCopy: boolean
  /** The preview the person saw for `excludePatterns`. The save is refused if it no longer holds; left out, nothing is checked. */
  readonly previewed?: StoragePolicyPreview
}
/** A non-destructive count of the stored copies a proposed never-copy list will remove. */
export interface StoragePolicyPreviewRequest { readonly excludePatterns: readonly string[] }
export interface StoragePolicyPreview { readonly matchCount: number; readonly matchBytes: number }
// result: StoragePolicy, with estimatedCopyBytes worked out again from the index
export type ReaderEvent =
  | { readonly kind: 'scan-started'; readonly scanId: ScanId; readonly sourceIds: readonly SourceId[]; readonly mode: 'incremental' | 'full' }
  | { readonly kind: 'scan-progress'; readonly scanId: ScanId; readonly progress: ScanProgress }
  | { readonly kind: 'scan-problem'; readonly scanId: ScanId; readonly report: FileProblemReport }
  | {
      readonly kind: 'scan-finished'
      readonly scanId: ScanId
      readonly outcome: 'done' | 'cancelled' | 'failed'
      readonly elapsed: Duration
      readonly indexVersion: number
      readonly error?: ApiError
    }
  | {
      readonly kind: 'index-changed'
      readonly indexVersion: number
      readonly projectIds: readonly ProjectId[] | 'all'
      readonly runIds: readonly RunId[] | 'all'
    }
  | { readonly kind: 'sources-changed' }          // the UI calls getSourcesView again
  | { readonly kind: 'record-progress'; readonly runId: RunId; readonly bytesDone: number; readonly bytesTotal: number }
  | { readonly kind: 'copy-progress'; readonly bytesDone: number; readonly bytesTotal: number }
  // A queued copy or delete failed in the background: the UI ends its copy progress and shows `why`.
  | { readonly kind: 'copy-failed'; readonly why: string }
export type ApiError =
  | { readonly kind: 'invalid-request'; readonly field: string; readonly why: string }
  | { readonly kind: 'not-found'; readonly what: 'run' | 'project' | 'source' | 'step' | 'scan'; readonly id: string }
  | { readonly kind: 'log-file-missing'; readonly runId: RunId; readonly path: AbsPath; readonly row: IndexRow }
  | { readonly kind: 'source-unreadable'; readonly path: AbsPath; readonly reason: FileAccessError['reason'] }
  | { readonly kind: 'source-exists'; readonly sourceId: SourceId }
  | { readonly kind: 'source-overlaps'; readonly sourceId: SourceId; readonly path: AbsPath }
  | { readonly kind: 'scan-running'; readonly scanId: ScanId }
  | { readonly kind: 'stale-cursor'; readonly runId: RunId }
  | { readonly kind: 'storage-failed'; readonly why: string }
  | { readonly kind: 'preview-stale'; readonly current: StoragePolicyPreview }  // `previewed` no longer matches; nothing was saved
  | { readonly kind: 'copy-running' }              // `previewed` cannot be checked while copies change; nothing was saved
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'internal'; readonly why: string }
