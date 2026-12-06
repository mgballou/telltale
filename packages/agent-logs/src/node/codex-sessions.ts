/**
 * The Node wrapper of the Codex session reader.
 * Listing and range reads go through `nodeFileAccess()` and `codexSessionFilesOf`.
 */

import type { CodexSessionsReader } from '../codex-sessions.js'
import { codexSessionFilesOf, codexSessionsReader } from '../codex-sessions.js'
import { absPath } from '../primitives.js'
import { nodeFileAccess } from './file-access-node.js'

// Keep the pure rate-limit parser surface available alongside this Node wrapper.
export { scan, hitOf, limitExceeded, printOf, shutUntil } from '../codex-rate-limits.js'

/** A reader over the folder at `sessionsDir`. Build one per process. */
export const codexSessionsReaderAt = (sessionsDir: string): CodexSessionsReader =>
  codexSessionsReader(codexSessionFilesOf(nodeFileAccess(), absPath(sessionsDir)))
