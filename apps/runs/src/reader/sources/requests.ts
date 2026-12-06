// The checks on the three source calls' params, at the wire's edge:
// a request that fails one is an `invalid-request` naming the field, never a throw.

import { absPath, isAbsolutePath, sourceId } from 'agent-logs'

import type { AddSourceRequest, ApiError, RelabelSourceRequest, RemoveSourceRequest } from '../api'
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

/** Rust's words when `add_source_folder` finds no folder (`sources.rs` `FolderRefusal::NotAFolder`). */
export const NO_FOLDER = 'No folder is at that path.'

/** Why Rust would not open a folder, as the error `addSource` gives. */
export function refusalOf(thrown: unknown, rootPath: AddSourceRequest['rootPath']): ApiError {
  const why = thrown instanceof Error ? thrown.message : String(thrown)
  if (why.includes(NO_FOLDER)) return { kind: 'source-unreadable', path: rootPath, reason: 'not-found' }
  return invalid('rootPath', why)
}
