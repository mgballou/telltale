// The wire rules: what crosses the transport, and the checks the
// receiving side makes at the boundary. A message that fails a check becomes an
// `invalid-request` reply; nothing here throws across the wire.

import { brand, checkedIdentifier, CoreError, sourceId } from 'agent-logs'
import type { SourceId } from 'agent-logs'

import type {
  ApiError,
  CallMessage,
  CallName,
  CancelMessage,
  CancelScanRequest,
  EventMessage,
  NoParams,
  ReaderCalls,
  RescanRequest,
  ReplyMessage,
  ScanId,
} from './api'

/** Every call in `ReaderCalls`, in the API's order. */
export const CALL_NAMES: readonly CallName[] = [
  'getIndexView',
  'search',
  'getProjectView',
  'getProjectTrends',
  'getDeliveryView',
  'getDeliveryList',
  'getRecordView',
  'getRecordSteps',
  'getStepDetail',
  'getShareSummary',
  'getCompareView',
  'getSourcesView',
  'addSource',
  'relabelSource',
  'removeSource',
  'rescanSources',
  'cancelScan',
  'getScanStatus',
  'previewStoragePolicy',
  'setStoragePolicy',
]

/** A `ScanId`: a non-empty, trimmed string, as the other ids are. */
export const scanId = (s: string): ScanId => brand(checkedIdentifier(s, 'A scan id'))

type Loose = Readonly<Record<string, unknown>>

export const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)

const isMessageId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)

export const isCallName = (v: unknown): v is CallName => typeof v === 'string' && CALL_NAMES.some((n) => n === v)

/** What arrived on the reader's side of the transport. */
export type Incoming =
  | { readonly kind: 'call'; readonly id: number; readonly call: CallName; readonly params: unknown }
  | { readonly kind: 'cancel'; readonly id: number }
  | { readonly kind: 'invalid'; readonly id: number; readonly error: ApiError }
  /** No id to answer to; the reader drops it. */
  | { readonly kind: 'unanswerable' }

export function readIncoming(message: unknown): Incoming {
  if (!isObject(message) || !isMessageId(message['id'])) return { kind: 'unanswerable' }
  const id = message['id']
  if (message['cancel'] === true) return { kind: 'cancel', id }
  const call = message['call']
  if (!isCallName(call)) {
    return { kind: 'invalid', id, error: invalid('call', `"${String(call)}" is not a reader call`) }
  }
  return { kind: 'call', id, call, params: message['params'] }
}

export const invalid = (field: string, why: string): ApiError => ({ kind: 'invalid-request', field, why })

const reasonOf = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown))

/** A checked value, or the `invalid-request` error that names what failed. */
export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ApiError }

export function brandOf<T>(field: string, make: () => T): Checked<T> {
  try {
    return { ok: true, value: make() }
  } catch (thrown) {
    if (thrown instanceof CoreError) return { ok: false, error: invalid(field, reasonOf(thrown)) }
    throw thrown
  }
}

export function checkNoParams(params: unknown): Checked<NoParams> {
  if (!isObject(params) || Object.keys(params).length > 0) {
    return { ok: false, error: invalid('params', 'This call takes no parameters: send {}') }
  }
  return { ok: true, value: {} }
}

export function checkRescan(params: unknown): Checked<RescanRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const { sourceIds, mode } = params
  if (mode !== 'incremental' && mode !== 'full') {
    return { ok: false, error: invalid('mode', 'Expected "incremental" or "full"') }
  }
  if (sourceIds === null) return { ok: true, value: { sourceIds: null, mode } }
  if (!Array.isArray(sourceIds)) {
    return { ok: false, error: invalid('sourceIds', 'Expected a list of source ids, or null for every source') }
  }
  const ids: SourceId[] = []
  for (const [i, raw] of sourceIds.entries()) {
    const field = `sourceIds[${String(i)}]`
    if (typeof raw !== 'string') return { ok: false, error: invalid(field, 'A source id is a string') }
    const checked = brandOf(field, () => sourceId(raw))
    if (!checked.ok) return checked
    ids.push(checked.value)
  }
  return { ok: true, value: { sourceIds: ids, mode } }
}

export function checkCancelScan(params: unknown): Checked<CancelScanRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const raw = params['scanId']
  if (typeof raw !== 'string') return { ok: false, error: invalid('scanId', 'A scan id is a string') }
  const checked = brandOf('scanId', () => scanId(raw))
  if (!checked.ok) return checked
  return { ok: true, value: { scanId: checked.value } }
}

/* ------------------------------------------------- the UI side's checks -- */

export const isEventMessage = (m: unknown): m is EventMessage => isObject(m) && isObject(m['event'])

export const isReplyMessage = (m: unknown): m is ReplyMessage =>
  isObject(m) && isMessageId(m['id']) && typeof m['ok'] === 'boolean'

/** The plain JSON form of a value: what the other side of the wire receives. */
export function overTheWire(value: unknown): unknown {
  const parsed: unknown = JSON.parse(JSON.stringify(value))
  return parsed
}

/** A call message, typed by its call name. */
export const callMessage = <N extends CallName>(id: number, call: N, params: ReaderCalls[N]['params']): CallMessage<N> => ({
  id,
  call,
  params,
})

export const cancelMessage = (id: number): CancelMessage => ({ id, cancel: true })
