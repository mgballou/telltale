// What the page asks of Rust to share a run (`src-tauri/src/share.rs`). Rust holds the server's
// address, the shared runs and their delete keys, and makes the requests. A key never comes back
// here: `SharedRun` says only whether this computer holds one.

import { invoke } from '@tauri-apps/api/core'

import { isObject } from '../reader/wire'

/** A run on this computer's list of shared runs. */
export interface SharedRun {
  readonly id: string
  /** The address it was sent to. */
  readonly server: string
  readonly url: string
  readonly runId: string
  readonly title: string
  readonly sharedAt: number
  readonly expiresAt: number
  /** Deleted from here, or already gone when this app asked the server to delete it. */
  readonly ended: 'deleted' | 'gone' | null
  readonly canDelete: boolean
}

export interface Sharing {
  /** Null while sharing is off. */
  readonly address: string | null
  readonly runs: readonly SharedRun[]
}

/** Why a request or a save failed (`ShareError` in Rust). */
export type ShareError =
  | { readonly kind: 'no-address' | 'bad-address' | 'no-connection' | 'no-answer' | 'too-large' | 'no-key' | 'unknown' }
  | { readonly kind: 'refused'; readonly field: string; readonly rule: string }
  | { readonly kind: 'too-many'; readonly minutes: number | null }
  | { readonly kind: 'server-failed' | 'not-telltale'; readonly status: number }
  | { readonly kind: 'redirected'; readonly to: string | null }
  | { readonly kind: 'unreadable' | 'internal'; readonly why: string }
  | { readonly kind: 'not-saved'; readonly why: string; readonly link: string | null }

export type ShareReply<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ShareError }

export interface RunToSend {
  /** Sent as it is, and the only part that is sent. */
  readonly body: string
  /** These two stay here, for the list of shared runs. */
  readonly runId: string
  readonly title: string
}

export interface ShareHost {
  state(): Promise<ShareReply<Sharing>>
  /** A blank address turns sharing off. */
  setAddress(address: string): Promise<ShareReply<Sharing>>
  send(run: RunToSend): Promise<ShareReply<SharedRun>>
  delete(id: string): Promise<ShareReply<Sharing>>
  /** Opens the link in the person's browser. */
  open(id: string): Promise<ShareReply<null>>
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const number = (v: unknown): number => (typeof v === 'number' ? v : 0)

export function shareErrorOf(thrown: unknown): ShareError {
  if (!isObject(thrown)) return { kind: 'internal', why: thrown instanceof Error ? thrown.message : String(thrown) }
  const { kind } = thrown
  switch (kind) {
    case 'no-address':
    case 'bad-address':
    case 'no-connection':
    case 'no-answer':
    case 'too-large':
    case 'no-key':
    case 'unknown':
      return { kind }
    case 'refused':
      return { kind, field: text(thrown['field']), rule: text(thrown['rule']) }
    case 'too-many':
      return { kind, minutes: typeof thrown['minutes'] === 'number' ? thrown['minutes'] : null }
    case 'server-failed':
    case 'not-telltale':
      return { kind, status: number(thrown['status']) }
    case 'redirected':
      return { kind, to: textOrNull(thrown['to']) }
    case 'not-saved':
      return { kind, why: text(thrown['why']), link: textOrNull(thrown['link']) }
    case 'unreadable':
      return { kind, why: text(thrown['why']) }
    default:
      return { kind: 'internal', why: text(thrown['why']) || 'unknown error' }
  }
}

function sharedRunOf(v: unknown): SharedRun {
  if (!isObject(v)) throw new Error('not a shared run')
  const { ended } = v
  return {
    id: text(v['id']),
    server: text(v['server']),
    url: text(v['url']),
    runId: text(v['runId']),
    title: text(v['title']),
    sharedAt: number(v['sharedAt']),
    expiresAt: Date.parse(text(v['expiresAt'])),
    ended: ended === 'deleted' || ended === 'gone' ? ended : null,
    canDelete: v['canDelete'] === true,
  }
}

function sharingOf(v: unknown): Sharing {
  if (!isObject(v) || !Array.isArray(v['runs'])) throw new Error('not a list of shared runs')
  return { address: textOrNull(v['address']), runs: v['runs'].map(sharedRunOf) }
}

async function reply<T>(command: string, args: Record<string, unknown>, read: (v: unknown) => T): Promise<ShareReply<T>> {
  try {
    return { ok: true, value: read(await invoke<unknown>(command, args)) }
  } catch (thrown) {
    return { ok: false, error: shareErrorOf(thrown) }
  }
}

export const nativeShareHost: ShareHost = {
  state: () => reply('share_state', {}, sharingOf),
  setAddress: (address) => reply('share_set_address', { address }, sharingOf),
  send: ({ body, runId, title }) => reply('share_send', { body, runId, title }, sharedRunOf),
  delete: (id) => reply('share_delete', { id }, sharingOf),
  open: (id) => reply('share_open', { id }, () => null),
}

/** `runs.example.com`, `localhost:8787`: how the page names a server. */
export function hostOf(address: string): string {
  try {
    return new URL(address).host
  } catch {
    return address
  }
}

/** The link opens nothing: deleted, gone from the server, or past its date. */
export const isOver = (run: SharedRun, now: number): boolean => run.ended !== null || !(run.expiresAt > now)
