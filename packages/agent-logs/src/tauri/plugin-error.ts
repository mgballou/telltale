/**
 * Sorts an error from `@tauri-apps/plugin-fs` into a `FileAccessReason`.
 *
 * The plugin rejects with a plain string (or an `Error` whose message is that
 * string), so the reason has to be read from the text. The texts below come
 * from `tauri-plugin-fs` 2.7.1 (`src/commands.rs`, `src/error.rs`), Tauri
 * 2.13's capability check, and the OS error each platform puts at the end.
 *
 * This file imports only types, so `scripts/app-check-m1/files.ts` can load it
 * under Windows Node (which strips the types) and sort the errors the built
 * app returns the same way the adapter does.
 */

import type { FileAccessReason } from '../errors.js'

/** The message carried by whatever the plugin rejected with. */
export function pluginErrorText(thrown: unknown): string {
  if (typeof thrown === 'string') return thrown
  if (thrown instanceof Error) return thrown.message
  if (typeof thrown === 'object' && thrown !== null && 'message' in thrown && typeof thrown.message === 'string') {
    return thrown.message
  }
  return String(thrown)
}

/**
 * The scope refused the path, or the capability file does not grant the command.
 *
 * - `forbidden path: <path>` is the plugin's `Error::PathForbidden`; a debug
 *   build adds `, maybe it is not allowed on the scope for ...`.
 * - `fs.stat not allowed. Permissions associated with this command: ...` is
 *   Tauri's answer when no capability grants the command at all.
 * - `Unsafe PathBuf: ...` is the plugin refusing a path that climbs with `..`.
 *
 * The first two are matched at the start of the message only: every I/O error
 * names its path, and a folder may be called anything.
 */
const REFUSED = /^(?:forbidden path: |[\w.:|-]+ not allowed[. ])|Unsafe PathBuf: /i

/** `(os error N)` at the end of an I/O failure: Windows codes, then POSIX `errno`. */
const OS_ERROR = /\(os error (\d+)\)/

const NOT_FOUND_CODES: ReadonlySet<number> = new Set([
  2, // ENOENT; Windows ERROR_FILE_NOT_FOUND
  3, // Windows ERROR_PATH_NOT_FOUND
  53, // Windows ERROR_BAD_NETPATH: the share is gone
  67, // Windows ERROR_BAD_NET_NAME
])

const DENIED_CODES_WINDOWS: ReadonlySet<number> = new Set([5]) // ERROR_ACCESS_DENIED
const DENIED_CODES_POSIX: ReadonlySet<number> = new Set([1, 13]) // EPERM, EACCES

const NOT_A_DIRECTORY_CODES_WINDOWS: ReadonlySet<number> = new Set([267]) // ERROR_DIRECTORY
const NOT_A_DIRECTORY_CODES_POSIX: ReadonlySet<number> = new Set([20]) // ENOTDIR

const IS_A_DIRECTORY_CODES_POSIX: ReadonlySet<number> = new Set([21]) // EISDIR

/** Windows messages end in a period before the code: `Access is denied. (os error 5)`. */
const WINDOWS_TEXT = /\.\s*\(os error \d+\)/

/**
 * The reason a plugin error stands for. A Windows `Access is denied` on
 * `open` may mean the path is a directory; the adapter checks that itself.
 */
export function reasonOfPluginError(thrown: unknown): FileAccessReason {
  const text = pluginErrorText(thrown)
  if (REFUSED.test(text)) return 'permission-denied'

  const match = OS_ERROR.exec(text)
  const code = match?.[1] === undefined ? null : Number(match[1])
  if (code === null) return 'io'
  if (NOT_FOUND_CODES.has(code)) return 'not-found'

  const windows = WINDOWS_TEXT.test(text)
  if (windows) {
    if (DENIED_CODES_WINDOWS.has(code)) return 'permission-denied'
    if (NOT_A_DIRECTORY_CODES_WINDOWS.has(code)) return 'not-a-directory'
    return 'io'
  }
  if (DENIED_CODES_POSIX.has(code)) return 'permission-denied'
  if (NOT_A_DIRECTORY_CODES_POSIX.has(code)) return 'not-a-directory'
  if (IS_A_DIRECTORY_CODES_POSIX.has(code)) return 'not-a-file'
  return 'io'
}

/** True when the scope or the capability file refused the call, before any disk access. */
export function isScopeRefusal(thrown: unknown): boolean {
  return REFUSED.test(pluginErrorText(thrown))
}
