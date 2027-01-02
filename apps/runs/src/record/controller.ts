// The record page's one selection, playhead and view, outside React, and which hours of a grouped
// run are open.
//
// The river, the playback controls, the step table and the step detail all read this object, and
// none owns it. Selecting a step or a wait anywhere moves the playhead to it. A point on the
// scrubber selects the latest step at or before it, and so does the playhead as it plays. A step,
// dot or wait picked by hand stays selected until the playhead reaches a step that starts after it.
//
// The playhead lives in `u`, its place on the river's squeezed axis, not in time: playing moves it
// at one speed across the drawn axis, so an idle break takes no longer than its 26 px, and a time
// taken back from `u` inside a break could never leave it.

import { tOf, uOf, WHOLE } from '../river/axis'
import type { SqueezedAxis, ViewSpan } from '../river/axis'
import { FOLDED } from '../river/model'
import type { Fold } from '../river/model'

export type Selection =
  | { readonly kind: 'step'; readonly id: string; readonly at: number; readonly sequenceIndex: number; /** Set for a sub-agent's step. */ readonly agent?: string }
  | { readonly kind: 'wait'; readonly id: string; readonly at: number }

/** Who moved something: a view that moved it itself need not scroll to it. */
export type ChangeSource = 'river' | 'keys' | 'table' | 'scrubber' | 'play' | 'failures' | 'costs'

export interface RecordChange {
  readonly what: 'selection' | 'playhead' | 'playing' | 'view' | 'axis' | 'groups'
  readonly source: ChangeSource
}

export type PlaybackSpeed = 1 | 2 | 4 | 8
const NEXT_SPEED: Readonly<Record<PlaybackSpeed, PlaybackSpeed>> = { 1: 2, 2: 4, 4: 8, 8: 1 }

/** What playing and stepping need of a step. */
export interface StepMoment {
  readonly id: string
  readonly sequenceIndex: number
  readonly startedAt: number
  readonly agent?: string | null
}

/** At 1×, the time to cross the whole axis. */
const WHOLE_MS = { short: 8000, long: 20_000 } as const
/** A frame that comes late moves the playhead no further than this much time would. */
const MAX_FRAME_MS = 100
/** A time taken back from `u` may fall a hair short of the step it came from. */
const SLACK_MS = 0.5

export class RecordController {
  selection: Selection | null = null
  /** What chose the selection. */
  selectedBy: ChangeSource | null = null
  playing = false
  speed: PlaybackSpeed = 1
  view: ViewSpan = WHOLE
  /** The hours of a grouped run that are open. */
  fold: Fold = FOLDED
  /** True while the river draws some hour as one mark. */
  grouped = false

  /** The river's squeezed axis, once it is laid out. */
  axis: SqueezedAxis | null = null
  private mode: 'short' | 'long' = 'short'
  private steps: readonly StepMoment[] = []
  /** Null until something moves it. */
  private u: number | null = null
  /** True while the playhead chose the selection; false once a person picks one by hand. */
  private following = false
  private last = 0
  private raf: number | null = null
  private readonly listeners = new Set<(change: RecordChange) => void>()

  /** The playhead: its place on the axis and the time there. */
  get playhead(): { readonly u: number; readonly time: number } | null {
    return this.u === null || this.axis === null ? null : { u: this.u, time: tOf(this.axis, this.u) }
  }

  subscribe(listener: (change: RecordChange) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** The axis as the river laid it out; the playhead keeps its time. */
  setAxis(axis: SqueezedAxis | null, mode: 'short' | 'long'): void {
    const time = this.playhead?.time
    const changed = axis !== this.axis
    this.axis = axis
    this.mode = mode
    if (changed) this.emit('axis', 'river')
    if (axis === null || time === undefined) return
    const u = uOf(axis, time)
    if (u !== this.u) {
      this.u = u
      this.emit('playhead', 'river')
    }
  }

  /** The steps on the river, in time order. A lane's page may bring one the playhead has reached. */
  setSteps(steps: readonly StepMoment[]): void {
    this.steps = steps
    this.pickAtPlayhead(this.playing ? 'play' : 'scrubber')
  }

  select(selection: Selection, source: ChangeSource): void {
    this.pause()
    this.following = false
    if (this.axis !== null) {
      this.u = uOf(this.axis, selection.at)
      this.emit('playhead', source)
    }
    this.put(selection, source)
  }

  /** The playhead to a point on the axis, and the step there. */
  seekU(u: number): void {
    this.pause()
    if (this.axis === null) return
    this.u = Math.max(0, Math.min(1, u))
    this.emit('playhead', 'scrubber')
    this.following = true
    this.pickAtPlayhead('scrubber')
  }

  /** One step on or back from the selection. */
  stepBy(dir: -1 | 1): void {
    const { steps, selection } = this
    if (steps.length === 0) return
    let next: number
    if (selection === null) next = dir > 0 ? 0 : steps.length - 1
    else {
      const held = steps.findIndex((s) => s.id === selection.id)
      if (held >= 0) next = held + dir
      else {
        // A wait, or a step the river does not draw: its neighbors in time.
        const before = this.countThrough(selection.at)
        next = dir > 0 ? before : before - 1
      }
    }
    const step = steps[Math.max(0, Math.min(steps.length - 1, next))]
    if (step !== undefined) this.select(momentOf(step), 'keys')
  }

  play(): void {
    if (this.playing || this.axis === null) return
    if (this.u === null || this.u >= 1) {
      this.u = 0
      this.following = true
      this.emit('playhead', 'play')
    }
    this.playing = true
    this.last = performance.now()
    this.emit('playing', 'play')
    this.pickAtPlayhead('play')
    this.raf = requestAnimationFrame(this.tick)
  }

  pause(): void {
    if (this.raf !== null) cancelAnimationFrame(this.raf)
    this.raf = null
    if (!this.playing) return
    this.playing = false
    this.emit('playing', 'play')
  }

  toggle(): void {
    if (this.playing) this.pause()
    else this.play()
  }

  cycleSpeed(): void {
    this.speed = NEXT_SPEED[this.speed]
    this.emit('playing', 'scrubber')
  }

  setView(view: ViewSpan, source: ChangeSource): void {
    if (view.startU === this.view.startU && view.endU === this.view.endU) return
    this.view = view
    this.emit('view', source)
  }

  openHour(bucket: number): void {
    if (this.fold.all || this.fold.hours.has(bucket)) return
    this.fold = { all: false, hours: new Set([...this.fold.hours, bucket]) }
    this.emit('groups', 'river')
  }

  /** Opens every hour; again folds them all. */
  toggleAllHours(): void {
    this.fold = this.fold.all ? FOLDED : { all: true, hours: new Set() }
    this.emit('groups', 'scrubber')
  }

  setGrouped(grouped: boolean): void {
    if (grouped === this.grouped) return
    this.grouped = grouped
    this.emit('groups', 'river')
  }

  /** A new run: nothing selected, the whole view, every hour folded. */
  reset(): void {
    this.pause()
    this.u = null
    this.following = false
    this.axis = null
    this.steps = []
    this.view = WHOLE
    this.fold = FOLDED
    this.setGrouped(false)
    this.put(null, 'river')
    this.emit('playhead', 'river')
  }

  private readonly tick = (now: number): void => {
    this.raf = null
    if (!this.playing || this.u === null) return
    const dt = Math.max(0, Math.min(MAX_FRAME_MS, now - this.last))
    this.last = now
    this.u = Math.min(1, this.u + (dt * this.speed) / WHOLE_MS[this.mode])
    this.emit('playhead', 'play')
    this.pickAtPlayhead('play')
    if (this.u >= 1) this.pause()
    else this.raf = requestAnimationFrame(this.tick)
  }

  /** How many steps start at or before `time`, by binary search. */
  private countThrough(time: number): number {
    let lo = 0
    let hi = this.steps.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((this.steps[mid]?.startedAt ?? 0) <= time) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  private pickAtPlayhead(source: ChangeSource): void {
    const at = this.playhead
    if (at === null) return
    const n = this.countThrough(at.time + SLACK_MS)
    const held = this.selection
    if (!this.following && held !== null && n <= this.countThrough(held.at + SLACK_MS)) return
    // Playing passes steps as it reaches them; a point before the first step means the first.
    if (n === 0 && source === 'play') return
    const step = this.steps[Math.max(0, n - 1)]
    if (step === undefined) return
    this.following = true
    this.put(momentOf(step), source)
  }

  private put(selection: Selection | null, source: ChangeSource): void {
    if (source !== 'costs' && selection?.id === this.selection?.id && selection?.kind === this.selection?.kind) return
    this.selection = selection
    this.selectedBy = source
    this.emit('selection', source)
  }

  private emit(what: RecordChange['what'], source: ChangeSource): void {
    for (const listener of [...this.listeners]) listener({ what, source })
  }
}

export const momentOf = (s: StepMoment): Selection => ({
  kind: 'step',
  id: s.id,
  at: s.startedAt,
  sequenceIndex: s.sequenceIndex,
  ...(s.agent === null || s.agent === undefined ? {} : { agent: s.agent }),
})
