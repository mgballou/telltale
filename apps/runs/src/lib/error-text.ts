// A failed call to the reader, in words: what happened, what to do next, and last the error's kind,
// for a bug report.

import type { ApiError } from '../reader/api'

/** What to do about an error, when its kind says more than the screen can. */
function nextOf(error: ApiError, otherwise: string): string {
  switch (error.kind) {
    case 'scan-running':
      return 'A scan is running. Try again when it ends.'
    case 'copy-running':
      return 'App storage is being updated. Try again when it ends.'
    case 'log-file-missing':
      return 'The log file is gone. Check its folder in Sources.'
    case 'source-unreadable':
      return 'A log folder could not be read. Check it in Sources.'
    default:
      return otherwise
  }
}

/** `Your runs did not load. Pick another range to try again. (Error: internal)` */
export function failureText(what: string, next: string, error: ApiError): string {
  return `${what} ${nextOf(error, next)} (Error: ${error.kind})`
}
