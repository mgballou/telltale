// `getDeliveryView`: did the work a goal asked for ship? Pure: the service passes in the index's
// entries, whose `delivery` marks the scan read from each log (`agent-logs`, `delivery/marks.ts`).
//
// **Joining.** A run belongs to a goal through the same pull request address, the same commit,
// or a link the user recorded. A pull request brings the commit it was opened on; a push that
// starts from a commit of the goal brings the commit it ends on. Nothing is read from a branch
// name, a title or a date.
//
// **Attempts.** Work by one run up to the next answer is one attempt. Work after an answer, or
// by another run on another commit, starts the next. A run that hands over a commit already
// handed over joins that attempt.
//
// **The answer.** A process that ended, a merge and a use are separate facts, and only a use
// ships. A use is always the user's record, since no command in a log says "I used it and it
// worked".
// - shipped: a use of the last attempt worked, and no refusal of that attempt stands.
// - not shipped: the last attempt was refused, or its last use failed, and no work followed.
// - unknown: everything else, with the reason. A link or record that cannot be placed makes the
//   answer unknown, since what it would say could turn it either way.

import { commitId, duration, instant, pullRequestAddress, runId, sameCommit, sumCostEstimates, PRICES_VERSION } from 'agent-logs'
import type { CostEstimate, DeliveryMark, Duration, Instant, RunId, ScanIndexEntry } from 'agent-logs'

import type {
  BrokenHandoff,
  DeliveryAttempt,
  DeliveryMerge,
  DeliveryReview,
  DeliveryRun,
  DeliveryStatus,
  DeliveryTotals,
  DeliveryUse,
  DeliveryView,
  DeliveryViewRequest,
  Figure,
  GoalLink,
  GoalRecord,
  NextStep,
  RunRole,
} from './delivery-types'
import { isTime } from './index-view'
import type { Checked } from './wire'
import { brandOf, invalid, isObject } from './wire'

/* ------------------------------------------------------------- the check -- */

const bad = (field: string, why: string): { readonly ok: false; readonly error: ReturnType<typeof invalid> } => ({ ok: false, error: invalid(field, why) })

function checkRunId(field: string, value: unknown): Checked<RunId> {
  return typeof value === 'string' ? brandOf(field, () => runId(value)) : bad(field, 'Expected a run id')
}

function checkAt(field: string, value: unknown): Checked<Instant | null> {
  if (value === null) return { ok: true, value: null }
  return isTime(value) ? { ok: true, value: instant(value) } : bad(field, 'Expected epoch milliseconds, or null')
}

function checkLink(field: string, link: unknown): Checked<GoalLink> {
  if (!isObject(link)) return bad(field, 'Expected an object')
  switch (link['kind']) {
    case 'pull-request': {
      const address = typeof link['address'] === 'string' ? pullRequestAddress(link['address']) : null
      return address === null ? bad(`${field}.address`, 'Expected https://<host>/<owner>/<repo>/pull/<number>') : { ok: true, value: { kind: 'pull-request', address } }
    }
    case 'commit': {
      const commit = typeof link['commit'] === 'string' ? commitId(link['commit']) : null
      return commit === null ? bad(`${field}.commit`, 'Expected 7 to 40 hex digits') : { ok: true, value: { kind: 'commit', commit } }
    }
    case 'run': {
      const id = checkRunId(`${field}.runId`, link['runId'])
      return id.ok ? { ok: true, value: { kind: 'run', runId: id.value } } : id
    }
    default:
      return bad(`${field}.kind`, 'Expected pull-request, commit or run')
  }
}

function checkRecord(field: string, record: unknown): Checked<GoalRecord> {
  if (!isObject(record)) return bad(field, 'Expected an object')
  const at = checkAt(`${field}.at`, record['at'])
  if (!at.ok) return at
  if (record['kind'] === 'use') {
    const { result } = record
    if (result !== 'worked' && result !== 'failed') return bad(`${field}.result`, 'Expected worked or failed')
    const commit = typeof record['commit'] === 'string' ? commitId(record['commit']) : null
    if (commit === null && record['commit'] !== null) return bad(`${field}.commit`, 'Expected 7 to 40 hex digits, or null')
    if (record['runId'] === null) {
      if (at.value === null) return bad(`${field}.at`, 'A use outside any run needs its time')
      return { ok: true, value: { kind: 'use', runId: null, at: at.value, result, commit } }
    }
    const id = checkRunId(`${field}.runId`, record['runId'])
    return id.ok ? { ok: true, value: { kind: 'use', runId: id.value, at: at.value, result, commit } } : id
  }
  const id = checkRunId(`${field}.runId`, record['runId'])
  if (!id.ok) return id
  if (record['kind'] === 'attempt') return { ok: true, value: { kind: 'attempt', runId: id.value, at: at.value } }
  if (record['kind'] !== 'review') return bad(`${field}.kind`, 'Expected attempt, review or use')
  const { answer } = record
  if (answer !== 'approved' && answer !== 'changes-requested') return bad(`${field}.answer`, 'Expected approved or changes-requested')
  return { ok: true, value: { kind: 'review', runId: id.value, at: at.value, answer } }
}

function checkList<T>(field: string, value: unknown, check: (field: string, item: unknown) => Checked<T>): Checked<readonly T[]> {
  if (!Array.isArray(value)) return bad(field, 'Expected a list')
  const out: T[] = []
  for (const [i, item] of value.entries()) {
    const checked = check(`${field}[${String(i)}]`, item)
    if (!checked.ok) return checked
    out.push(checked.value)
  }
  return { ok: true, value: out }
}

export function checkDeliveryViewRequest(params: unknown): Checked<DeliveryViewRequest> {
  if (!isObject(params)) return bad('params', 'Expected an object')
  const { goal, asOf } = params
  if (!isTime(asOf)) return bad('asOf', 'Expected epoch milliseconds')
  if (!isObject(goal)) return bad('goal', 'Expected an object')
  const { asked } = goal
  if (asked !== null && typeof asked !== 'string') return bad('goal.asked', 'Expected text, or null')
  const links = checkList('goal.links', goal['links'], checkLink)
  if (!links.ok) return links
  const records = checkList('goal.records', goal['records'], checkRecord)
  if (!records.ok) return records
  const text = asked?.trim() ?? ''
  return { ok: true, value: { goal: { asked: text === '' ? null : text, links: links.value, records: records.value }, asOf: instant(asOf) } }
}

/* -------------------------------------------------------------- the links -- */

export const marksIn = (entry: ScanIndexEntry): readonly DeliveryMark[] => entry.delivery?.marks ?? []

export const isWork = (m: DeliveryMark): m is Extract<DeliveryMark, { kind: 'opened' | 'committed' | 'pushed' }> =>
  m.kind === 'opened' || m.kind === 'committed' || m.kind === 'pushed'

/** The pull requests and commits of one goal. */
class Links {
  readonly pullRequests = new Set<string>()
  #commits: string[] = []

  get commits(): readonly string[] {
    return this.#commits
  }

  /** Adds a commit, keeping the longest spelling. True when it is new. */
  addCommit(commit: string): boolean {
    const i = this.#commits.findIndex((c) => sameCommit(c, commit))
    if (i === -1) {
      this.#commits.push(commit)
      return true
    }
    if (commit.length > (this.#commits[i]?.length ?? 0)) this.#commits[i] = commit
    return false
  }

  addPullRequest(address: string): boolean {
    if (this.pullRequests.has(address)) return false
    this.pullRequests.add(address)
    return true
  }

  has(commit: string | null): boolean {
    return commit !== null && this.#commits.some((c) => sameCommit(c, commit))
  }

  holds(mark: DeliveryMark): boolean {
    switch (mark.kind) {
      case 'opened':
      case 'looked':
        return (mark.pullRequest !== null && this.pullRequests.has(mark.pullRequest)) || this.has(mark.commit)
      case 'pushed':
        return (mark.pullRequest !== null && this.pullRequests.has(mark.pullRequest)) || this.has(mark.from) || this.has(mark.to)
      case 'committed':
        return this.has(mark.commit)
      case 'reviewed':
      case 'merged':
        return this.pullRequests.has(mark.pullRequest)
    }
  }

  /** Takes in what a mark of the goal ties to it. True when it brought something new. */
  follow(mark: DeliveryMark): boolean {
    if (!isWork(mark) || !this.holds(mark)) return false
    let grew = false
    if (mark.kind !== 'committed' && mark.pullRequest !== null) grew = this.addPullRequest(mark.pullRequest)
    const commits = mark.kind === 'pushed' ? [mark.from, mark.to] : [mark.commit]
    for (const commit of commits) if (commit !== null && this.addCommit(commit)) grew = true
    return grew
  }
}

/** The pull requests a run worked on; failing any, those it reviewed or merged; failing any, those it looked at. */
export function pullRequestsOf(entry: ScanIndexEntry): readonly string[] {
  const of = (...kinds: readonly DeliveryMark['kind'][]): readonly string[] => [
    ...new Set(marksIn(entry).flatMap((m) => (kinds.includes(m.kind) && m.kind !== 'committed' && m.pullRequest !== null ? [m.pullRequest] : []))),
  ]
  return [of('opened', 'pushed'), of('reviewed', 'merged'), of('looked')].find((found) => found.length > 0) ?? []
}

function linksOf(goal: DeliveryViewRequest['goal'], entries: ReadonlyMap<RunId, ScanIndexEntry>, gaps: string[]): Links {
  const links = new Links()
  const runs: RunId[] = []
  for (const link of goal.links) {
    if (link.kind === 'pull-request') links.addPullRequest(link.address)
    else if (link.kind === 'commit') links.addCommit(link.commit)
    else runs.push(link.runId)
  }
  for (const id of runs) {
    const entry = entries.get(id)
    if (entry === undefined) continue
    const found = pullRequestsOf(entry)
    if (found.some((address) => links.pullRequests.has(address))) continue
    if (found.length > 1) {
      gaps.push(`The run worked on ${String(found.length)} pull requests, so it does not say which one is this goal's: ${found.join(', ')}`)
    } else if (found[0] !== undefined) {
      links.addPullRequest(found[0])
    } else {
      for (const m of marksIn(entry)) {
        if (m.kind === 'committed') links.addCommit(m.commit)
        else if (m.kind === 'pushed') links.addCommit(m.to)
      }
    }
  }
  // Each pass can bring a commit that ties in a mark passed over before.
  for (let grew = true; grew; ) {
    grew = false
    for (const entry of entries.values()) for (const mark of marksIn(entry)) if (links.follow(mark)) grew = true
  }
  return links
}

/**
 * The pull requests that the logs alone tie to this commit, by the rules of a goal's own page. A
 * short id can stand for two commits, and a goal takes in only one of them. So the tie must hold
 * from both ends: the commit's goal has the pull request, and the pull request's goal the commit.
 */
export function pullRequestsTiedTo(commit: string, entries: readonly ScanIndexEntry[]): readonly string[] {
  const byId = new Map(entries.map((e) => [e.runId, e]))
  const goalOf = (link: GoalLink): Links => linksOf({ asked: null, links: [link], records: [] }, byId, [])
  return [...goalOf({ kind: 'commit', commit }).pullRequests].filter((address) => goalOf({ kind: 'pull-request', address }).has(commit))
}

/* ------------------------------------------------------------- the events -- */

type GoalEvent =
  | { readonly kind: 'work'; readonly at: Instant; readonly runId: RunId; readonly commit: string | null }
  | (Omit<DeliveryReview, 'separate'> & { readonly kind: 'review' })
  | (Omit<DeliveryUse, 'counts'> & { readonly kind: 'use'; readonly maker: boolean })

interface Events {
  readonly events: readonly GoalEvent[]
  readonly merges: readonly DeliveryMerge[]
  readonly mentions: ReadonlySet<RunId>
}

const ORDER: Readonly<Record<GoalEvent['kind'], number>> = { work: 0, review: 1, use: 2 }

function eventsOf(goal: DeliveryViewRequest['goal'], entries: ReadonlyMap<RunId, ScanIndexEntry>, links: Links, gaps: string[]): Events {
  let events: GoalEvent[] = []
  const merges: DeliveryMerge[] = []
  const mentions = new Set<RunId>()
  // A forked session starts with a copy of its parent's log. The run that began first keeps the marks.
  const seen = new Set<string>()
  for (const entry of [...entries.values()].sort((a, b) => a.startedAt - b.startedAt)) {
    let used = false
    for (const mark of marksIn(entry)) {
      if (!links.holds(mark)) continue
      used = true
      if (mark.kind === 'looked') {
        mentions.add(entry.runId)
        continue
      }
      const key = JSON.stringify(mark)
      if (seen.has(key)) continue
      seen.add(key)
      if (mark.kind === 'reviewed') {
        events.push({ kind: 'review', at: mark.at, runId: entry.runId, answer: mark.answer, confirmed: mark.confirmed, source: 'log', pullRequest: mark.pullRequest })
      } else if (mark.kind === 'merged') {
        merges.push({ pullRequest: mark.pullRequest, runId: entry.runId, at: mark.at, confirmed: mark.confirmed })
      } else {
        events.push({ kind: 'work', at: mark.at, runId: entry.runId, commit: mark.kind === 'pushed' ? mark.to : mark.commit })
      }
    }
    if (used && entry.delivery?.cut === true) gaps.push('A run of this goal has more pull request and commit steps than the index keeps')
  }

  for (const record of goal.records) {
    if (record.kind === 'use') continue
    const at = record.at ?? entries.get(record.runId)?.endedAt
    if (at === undefined) {
      gaps.push(`A recorded ${record.kind} names a run that is not in the index, and gives no time`)
      continue
    }
    if (record.kind === 'attempt') {
      // The log's own marks say which commit and when, so a record adds only a time it gives.
      if (record.at !== null || !events.some((e) => e.kind === 'work' && e.runId === record.runId)) events.push({ kind: 'work', at, runId: record.runId, commit: null })
    } else {
      const same = (e: GoalEvent): boolean => e.kind === 'review' && e.runId === record.runId && e.answer === record.answer && e.at === at
      if (events.some((e) => same(e) && e.kind === 'review' && e.confirmed)) continue
      events = events.filter((e) => !same(e))
      events.push({ kind: 'review', at, runId: record.runId, answer: record.answer, confirmed: true, source: 'recorded', pullRequest: null })
    }
  }
  const work = events.filter((event) => event.kind === 'work')
  const makers = new Set(work.map((event) => event.runId))
  const firstWork = work.reduce((first, event) => Math.min(first, event.at), Infinity)
  let earlyUse = false
  for (const record of goal.records) {
    if (record.kind !== 'use') continue
    const { runId, result, commit } = record
    const maker = runId !== null && makers.has(runId)
    const at = record.at ?? (runId === null ? undefined : entries.get(runId)?.startedAt)
    if (at === undefined) {
      if (!maker) gaps.push('A recorded use names a run that is not in the index, and gives no time')
    } else if (firstWork !== Infinity && at < firstWork) {
      // Only a separate check can make the delivery uncertain.
      if (!maker) earlyUse = true
    } else {
      events.push({ kind: 'use', at, runId, result, commit, maker })
    }
  }
  if (earlyUse) gaps.push('A recorded use is older than the first attempt')
  events.sort((a, b) => a.at - b.at || ORDER[a.kind] - ORDER[b.kind])
  return { events, merges: merges.sort((a, b) => a.at - b.at), mentions }
}

/* ----------------------------------------------------------- the attempts -- */

interface Draft {
  readonly number: number
  readonly runIds: RunId[]
  commit: string | null
  at: Instant
  readonly reviews: DeliveryReview[]
  readonly uses: DeliveryUse[]
}

function attemptsOf(events: readonly GoalEvent[]): readonly Draft[] {
  const drafts: Draft[] = []
  const next = (at: Instant): Draft => {
    const draft: Draft = { number: drafts.length + 1, runIds: [], commit: null, at, reviews: [], uses: [] }
    drafts.push(draft)
    return draft
  }
  for (const event of events) {
    const last = drafts.at(-1)
    if (event.kind === 'work') {
      const handedOver = event.commit !== null && typeof last?.commit === 'string' && sameCommit(last.commit, event.commit)
      const answered = last !== undefined && (last.uses.some((u) => u.counts.kind === 'yes') || last.reviews.some((r) => r.answer !== 'commented'))
      const goesOn = last !== undefined && (handedOver || (!answered && last.runIds.includes(event.runId)))
      const draft = goesOn ? last : next(event.at)
      if (!draft.runIds.includes(event.runId)) draft.runIds.push(event.runId)
      if (!handedOver) draft.commit = event.commit ?? draft.commit
      if (!answered || !goesOn) draft.at = event.at
      continue
    }
    const draft = last ?? next(event.at)
    if (event.kind === 'review') {
      const { runId: by, at, answer, confirmed, source, pullRequest } = event
      draft.reviews.push({ runId: by, at, answer, confirmed, source, pullRequest, separate: !draft.runIds.includes(by) })
      continue
    }
    const { runId: by, at, result, commit, maker } = event
    const why =
      maker
        ? 'The run that used it also made it, so this is not a separate check'
        : commit !== null && draft.commit === null
          ? 'The log does not show which commit the attempt handed over, so it cannot be matched to the one used'
          : commit !== null && draft.commit !== null && !sameCommit(commit, draft.commit)
            ? 'It used another commit than the last attempt handed over'
            : null
    draft.uses.push({ runId: by, at, result, commit, counts: why === null ? { kind: 'yes' } : { kind: 'no', why } })
  }
  return drafts
}

/* ------------------------------------------------------------- the answer -- */

interface Verdict {
  readonly status: DeliveryStatus
  readonly why: string
  readonly brokenHandoff: BrokenHandoff | null
  readonly next: NextStep
}

/**
 * The review answer that stands. A comment answers nothing, a maker does not approve its own
 * work, and an approval the log does not show as sent lifts no refusal.
 */
function standingOf(attempt: Draft): DeliveryReview | null {
  let standing: DeliveryReview | null = null
  for (const review of attempt.reviews) {
    if (review.answer === 'commented') continue
    if (review.answer === 'approved' && (!review.separate || !review.confirmed)) continue
    standing = review
  }
  return standing
}

function verdictOf(attempts: readonly Draft[], merges: readonly DeliveryMerge[], gaps: readonly string[]): Verdict {
  const last = attempts.at(-1)
  const maker = last?.runIds.at(-1) ?? null
  const unknown = (step: BrokenHandoff['step'], why: string, next: NextStep, runId = maker): Verdict => ({
    status: 'unknown',
    why,
    brokenHandoff: { step, state: 'unproven', attempt: last?.number ?? null, runId, why },
    next,
  })
  if (gaps[0] !== undefined) {
    return unknown('attempt', gaps[0], { kind: 'link', text: 'Link the missing run, pull request or commit to this goal.' })
  }
  if (last === undefined) {
    return unknown('attempt', 'No run is linked to this goal by a pull request, a commit or a record', {
      kind: 'link',
      text: 'Link the pull request, the commit or the run that did the work.',
    })
  }
  const name = `attempt ${String(last.number)}`
  const standing = standingOf(last)
  if (standing?.answer === 'changes-requested') {
    if (!standing.confirmed) {
      return unknown('review', `The log does not show whether the review that asks for changes to ${name} was sent`, { kind: 'review', text: `Check the review of ${name}, and record its answer.` }, standing.runId)
    }
    const why = `A review asked for changes to ${name}, and no later attempt is linked`
    return {
      status: 'not-shipped',
      why,
      brokenHandoff: { step: 'correction', state: 'broken', attempt: last.number, runId: standing.runId, why },
      next: { kind: 'correct', text: `Correct ${name}, then use the result in a separate run and record how it went.` },
    }
  }
  const use = last.uses.filter((u) => u.counts.kind === 'yes').at(-1)
  if (use?.result === 'failed') {
    const why = `Someone used ${name} and it failed, and no later attempt is linked`
    return {
      status: 'not-shipped',
      why,
      brokenHandoff: { step: 'use', state: 'broken', attempt: last.number, runId: use.runId ?? maker, why },
      next: { kind: 'correct', text: `Fix what failed in ${name}, then use the result again and record how it went.` },
    }
  }
  if (use !== undefined) {
    return { status: 'shipped', why: `Someone used ${name} and it worked`, brokenHandoff: null, next: { kind: 'none', text: 'Nothing is left to do.' } }
  }
  const refused = last.uses.at(-1)
  if (refused?.counts.kind === 'no') {
    return unknown('use', refused.counts.why, { kind: 'use', text: `Use the result of ${name} in a separate run, and record how it went.` }, refused.runId ?? maker)
  }
  const merged = merges.some((m) => m.confirmed && m.at >= last.at)
  if (standing === null && !merged) {
    return unknown('review', `No answer from a review of ${name} is linked, and nothing shows that anyone used it`, {
      kind: 'review',
      text: `Have a separate run review ${name}, or use its result and record how it went.`,
    })
  }
  return unknown('use', `Nothing shows that anyone used ${name}${merged ? '. It was merged, which is not a use' : ''}`, {
    kind: 'use',
    text: `Use the result of ${name} in a separate run, and record how it went.`,
  })
}

/* ------------------------------------------------------------- the totals -- */

const measured = <T>(value: T): Figure<T> => ({ kind: 'measured', value })
const unmeasured = (why: string): { readonly kind: 'unmeasured'; readonly why: string } => ({ kind: 'unmeasured', why })

function tokensOf(entry: ScanIndexEntry): Figure<number> {
  if (entry.tokens.kind === 'unmeasured') return unmeasured(entry.tokens.why)
  const sessions = entry.tokensBySession
  const read = sessions.filter((s) => s.length > 0).length
  if (read === sessions.length) return measured(entry.tokensTotal)
  return { kind: 'partial', value: entry.tokensTotal, measuredRuns: 0, totalRuns: 1, why: `${String(sessions.length - read)} of the run's ${String(sessions.length)} sessions logged no token usage` }
}

/** The sum of the parts that have a value, and how many runs it covers in full. */
function sumOf(parts: readonly Figure<number>[]): Figure<number> {
  const whys = new Set<string>()
  let sum = 0
  let any = false
  let whole = 0
  for (const part of parts) {
    if (part.kind !== 'unmeasured') {
      sum += part.value
      any = true
    }
    if (part.kind === 'measured') whole += 1
    else whys.add(part.why)
  }
  if (parts.length === 0) return unmeasured('No run is linked to this goal')
  if (whole === parts.length) return measured(sum)
  const why = [...whys].join('; ')
  return any ? { kind: 'partial', value: sum, measuredRuns: whole, totalRuns: parts.length, why } : unmeasured(why)
}

const asDuration = (f: Figure<number>): Figure<Duration> => (f.kind === 'unmeasured' ? f : { ...f, value: duration(f.value) })

const NOT_INDEXED = 'The run is not in the index'
const NO_MAKER = 'No log shows the run that made an attempt'

function totalsOf(counted: readonly (ScanIndexEntry | null)[], attempts: readonly Draft[], events: Events, status: DeliveryStatus, asOf: Instant): DeliveryTotals {
  // An attempt nobody's log shows still cost something: it counts as a run with no figure.
  const makers = attempts.filter((a) => a.runIds.length === 0).length
  const parts = <T>(of: (entry: ScanIndexEntry) => T, none: (why: string) => T): readonly T[] => [
    ...counted.map((entry) => (entry === null ? none(NOT_INDEXED) : of(entry))),
    ...Array.from({ length: makers }, () => none(NO_MAKER)),
  ]
  const costEstimate = sumCostEstimates(
    parts<CostEstimate>(
      (e) => e.costEstimate,
      (why) => ({ kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why }),
    ),
  )
  const times = [...events.events, ...events.merges].map((e) => Number(e.at))
  const first = Math.min(...times)
  const last = Math.max(...times)
  const none = unmeasured('No handoff is linked to this goal')
  return {
    runCount: counted.length,
    retries: attempts.length === 0 ? unmeasured('No attempt is linked to this goal') : measured(attempts.length - 1),
    elapsed: times.length === 0 ? none : measured(duration(last - first)),
    openWait: times.length === 0 ? none : measured(duration(status === 'shipped' ? 0 : Math.max(0, asOf - last))),
    waitedOnYou: asDuration(sumOf(parts<Figure<number>>((e) => measured(Number(e.totalWaitDuration)), unmeasured))),
    tokens: sumOf(parts<Figure<number>>(tokensOf, unmeasured)),
    costEstimate,
    costPerDelivery:
      status === 'shipped'
        ? { kind: 'estimated', deliveries: 1, costEstimate }
        : { kind: 'undefined', why: 'No delivery is verified, so there is nothing to divide the cost by' },
  }
}

/* --------------------------------------------------------------- the view -- */

function runRowOf(id: RunId, roles: readonly RunRole[], entry: ScanIndexEntry | undefined, links: Links): DeliveryRun {
  if (entry === undefined) return { runId: id, roles, servesOtherGoals: false, found: { kind: 'missing', why: NOT_INDEXED } }
  const others = marksIn(entry).some((m) => m.kind !== 'committed' && m.kind !== 'looked' && m.pullRequest !== null && !links.pullRequests.has(m.pullRequest))
  return {
    runId: id,
    roles,
    servesOtherGoals: others,
    found: {
      kind: 'indexed',
      title: entry.title,
      sourceLabel: entry.sourceLabel,
      primaryModel: entry.primaryModel,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      tokens: tokensOf(entry),
      costEstimate: entry.costEstimate,
    },
  }
}

/** The last maker's own process: its turn ended, or its log does not say so. */
function turnEndedOf(attempt: Draft, entries: ReadonlyMap<RunId, ScanIndexEntry>): Figure<Instant> {
  const maker = attempt.runIds.at(-1)
  if (maker === undefined) return unmeasured(NO_MAKER)
  const entry = entries.get(maker)
  if (entry === undefined) return unmeasured(NOT_INDEXED)
  const at = entry.delivery?.turnEndedAt ?? null
  return at === null ? unmeasured('The log does not show that the last turn ended') : measured(at)
}

export function deliveryViewOf(request: DeliveryViewRequest, inputs: { readonly entries: readonly ScanIndexEntry[] }): Checked<DeliveryView> {
  const { goal, asOf } = request
  const entries = new Map(inputs.entries.map((e) => [e.runId, e]))
  for (const link of goal.links) {
    if (link.kind === 'run' && !entries.has(link.runId)) return { ok: false, error: { kind: 'not-found', what: 'run', id: link.runId } }
  }

  const gaps: string[] = []
  const links = linksOf(goal, entries, gaps)
  const events = eventsOf(goal, entries, links, gaps)
  const drafts = attemptsOf(events.events)
  const verdict = verdictOf(drafts, events.merges, gaps)

  const roles = new Map<RunId, Set<RunRole>>()
  const give = (id: RunId, role: RunRole): void => {
    roles.set(id, (roles.get(id) ?? new Set<RunRole>()).add(role))
  }
  for (const e of events.events) if (e.runId !== null) give(e.runId, e.kind === 'work' ? 'attempt' : e.kind)
  for (const m of events.merges) give(m.runId, 'merge')
  // A recorded run nothing could place is still one of the goal's runs, with figures nobody has.
  for (const r of goal.records) if (r.runId !== null) give(r.runId, r.kind)
  const counted = [...roles.keys()].map((id) => entries.get(id) ?? null)
  for (const id of events.mentions) if (!roles.has(id)) give(id, 'mention')
  // A run the goal was opened from is shown even when its log ties it to nothing.
  for (const link of goal.links) if (link.kind === 'run' && !roles.has(link.runId)) give(link.runId, 'mention')
  const startOf = (id: RunId): number => entries.get(id)?.startedAt ?? Number.POSITIVE_INFINITY
  const runs = [...roles]
    .sort(([a], [b]) => (startOf(a) === startOf(b) ? (a < b ? -1 : 1) : startOf(a) - startOf(b)))
    .map(([id, held]) => runRowOf(id, [...held], entries.get(id), links))

  const maker = drafts[0]?.runIds[0]
  const title = maker === undefined ? undefined : entries.get(maker)?.title
  return {
    ok: true,
    value: {
      asked:
        goal.asked !== null
          ? { kind: 'stated', text: goal.asked }
          : maker !== undefined && title !== undefined
            ? { kind: 'from-run', text: title, runId: maker }
            : { kind: 'unknown', why: 'The goal states no request, and no first attempt is in the index' },
      ...verdict,
      pullRequests: [...links.pullRequests],
      commits: links.commits,
      attempts: drafts.map((d): DeliveryAttempt => ({ ...d, turnEnded: turnEndedOf(d, entries) })),
      merges: events.merges,
      runs,
      totals: totalsOf(counted, drafts, events, verdict.status, asOf),
      gaps,
    },
  }
}
