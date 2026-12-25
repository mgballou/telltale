// The checks on the three source calls' params, at the wire's edge:
// a request that fails one is an `invalid-request` naming the field, never a throw.

import { absPath, isAbsolutePath, sourceId } from 'agent-logs'

import type { AddSourceRequest, ApiError, RelabelSourceRequest, RemoveSourceRequest, StoragePolicyPreview, StoragePolicyPreviewRequest, StoragePolicyRequest } from '../api'
import type { Checked } from '../wire'
import { brandOf, invalid, isObject } from '../wire'
import { checkLabel } from './config'

const notObject: Checked<never> = { ok: false, error: invalid('params', 'Expected an object') }

export function checkAddSource(params: unknown): Checked<AddSourceRequest> {
  if (!isObject(params)) return notObject
  const { rootPath, label } = params
  if (typeof rootPath !== 'string' || !isAbsolutePath(rootPath)) {
    return { ok: false, error: invalid('rootPath', 'Expected an absolute folder path with no space at either end') }
  }
  if (label === null || label === undefined) return { ok: true, value: { rootPath: absPath(rootPath), label: null } }
  const checked = checkLabel(label, 'label')
  if (!checked.ok) return checked
  return { ok: true, value: { rootPath: absPath(rootPath), label: checked.value } }
}

function checkSourceId(raw: unknown): Checked<RelabelSourceRequest['sourceId']> {
  if (typeof raw !== 'string') return { ok: false, error: invalid('sourceId', 'A source id is a string') }
  return brandOf('sourceId', () => sourceId(raw))
}

export function checkRelabelSource(params: unknown): Checked<RelabelSourceRequest> {
  if (!isObject(params)) return notObject
  const id = checkSourceId(params['sourceId'])
  if (!id.ok) return id
  const label = checkLabel(params['label'], 'label')
  if (!label.ok) return label
  return { ok: true, value: { sourceId: id.value, label: label.value } }
}

export function checkRemoveSource(params: unknown): Checked<RemoveSourceRequest> {
  if (!isObject(params)) return notObject
  const id = checkSourceId(params['sourceId'])
  if (!id.ok) return id
  const remove = params['deleteStoredCopy']
  if (typeof remove !== 'boolean') return { ok: false, error: invalid('deleteStoredCopy', 'Expected true or false') }
  return { ok: true, value: { sourceId: id.value, deleteStoredCopy: remove } }
}

function checkPatterns(raw: unknown): Checked<readonly string[]> {
  if (!Array.isArray(raw)) return { ok: false, error: invalid('excludePatterns', 'Expected a list of strings') }
  const patterns: string[] = []
  for (const [i, value] of raw.entries()) {
    if (typeof value !== 'string' || value.trim() !== value || value.length === 0) {
      return { ok: false, error: invalid(`excludePatterns[${String(i)}]`, 'A pattern must be a non-blank string without padding') }
    }
    patterns.push(value)
  }
  return { ok: true, value: patterns }
}

export function checkStoragePolicyPreview(params: unknown): Checked<StoragePolicyPreviewRequest> {
  if (!isObject(params)) return notObject
  const patterns = checkPatterns(params['excludePatterns'])
  return patterns.ok ? { ok: true, value: { excludePatterns: patterns.value } } : patterns
}

function checkPreviewed(raw: unknown): Checked<StoragePolicyPreview> {
  if (!isObject(raw)) return { ok: false, error: invalid('previewed', 'Expected a preview') }
  const { matchCount, matchBytes } = raw
  const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (!isCount(matchCount) || !isCount(matchBytes)) return { ok: false, error: invalid('previewed', 'Expected a whole matchCount and matchBytes') }
  return { ok: true, value: { matchCount, matchBytes } }
}

export function checkStoragePolicy(params: unknown): Checked<StoragePolicyRequest> {
  if (!isObject(params)) return notObject
  if (typeof params['keepCopy'] !== 'boolean') return { ok: false, error: invalid('keepCopy', 'Expected true or false') }
  if (typeof params['purgeStoredCopy'] !== 'boolean') return { ok: false, error: invalid('purgeStoredCopy', 'Expected true or false') }
  const patterns = checkPatterns(params['excludePatterns'])
  if (!patterns.ok) return patterns
  const policy = { keepCopy: params['keepCopy'], purgeStoredCopy: params['purgeStoredCopy'], excludePatterns: patterns.value }
  if (params['previewed'] === undefined) return { ok: true, value: policy }
  const previewed = checkPreviewed(params['previewed'])
  return previewed.ok ? { ok: true, value: { ...policy, previewed: previewed.value } } : previewed
}

/** Rust's words when `add_source_folder` finds no folder (`sources.rs` `FolderRefusal::NotAFolder`). */
export const NO_FOLDER = 'No folder is at that path.'

/** Why Rust would not open a folder, as the error `addSource` gives. */
export function refusalOf(thrown: unknown, rootPath: AddSourceRequest['rootPath']): ApiError {
  const why = thrown instanceof Error ? thrown.message : String(thrown)
  if (why.includes(NO_FOLDER)) return { kind: 'source-unreadable', path: rootPath, reason: 'not-found' }
  return invalid('rootPath', why)
}
