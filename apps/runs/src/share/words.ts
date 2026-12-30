// What a failed request says. Each one tells what happened, whether the data got there, and what
// to do next.

import { APP_NAME } from '../app-name'
import type { ShareError } from './share-host'

/** `Jan 28, 2027, 13:00`, in this computer's time zone. */
export const dateText = (at: number): string =>
  Number.isFinite(at) ? new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }).format(at) : 'a date the server did not give'

const minutesText = (n: number | null): string => (n === null ? 'Try again later.' : `Try again in ${String(n)} ${n === 1 ? 'minute' : 'minutes'}.`)

function shared(error: ShareError, host: string): string {
  switch (error.kind) {
    case 'no-address':
      return 'No server address is set. Add one on Sources.'
    case 'bad-address':
      return 'Use an address that starts with https://. Plain http:// works only for a server on this computer.'
    case 'redirected':
      return `${host} pointed to ${error.to ?? 'another address'}. ${APP_NAME} asks only the address you typed, so it stopped there.`
    case 'server-failed':
      return `${host} failed (error ${String(error.status)}). Try again later.`
    case 'too-many':
      return `${host} is taking no more requests from you for now. ${minutesText(error.minutes)}`
    case 'unreadable':
      return `${APP_NAME} could not read sharing.json in its data folder (${error.why}), and changed nothing.`
    case 'unknown':
      return 'That run is no longer on the list of shared runs.'
    case 'not-saved':
      return `${APP_NAME} could not save sharing.json in its data folder: ${error.why}`
    case 'internal':
      return `Something went wrong in ${APP_NAME}: ${error.why}`
    case 'no-connection':
      return `Could not connect to ${host}.`
    case 'no-answer':
      return `${host} did not answer.`
    case 'too-large':
    case 'refused':
      return `${host} refused the request.`
    case 'not-telltale':
      return `${host} answered, but not as a ${APP_NAME} share server does (status ${String(error.status)}).`
    case 'no-key':
      return `This computer holds no key that ${host} takes for this run.`
  }
}

export function sendErrorText(error: ShareError, host: string): string {
  switch (error.kind) {
    case 'no-connection':
      return `Could not connect to ${host}, so nothing was sent. Check the address, and that the server is running.`
    case 'no-answer':
      return `${host} did not answer, so the run may or may not be there. Send it again: the same data always gets the same link. If the run did get there, ${APP_NAME} may have no key to delete it, and it stays until its end date.`
    case 'too-large':
      return `This run is too large for ${host}. The server kept nothing, and sending it again will not help.`
    case 'refused':
      return `${host} refused the data and kept nothing. It wants ${error.field} to be ${error.rule}. The server may run another version of ${APP_NAME}.`
    case 'server-failed':
      return `${shared(error, host)} The same data always gets the same link, so sending again is safe.`
    case 'not-telltale':
      return `${shared(error, host)} The data did reach it. Check the address.`
    case 'unreadable':
      return `${APP_NAME} could not read its list of shared runs (sharing.json in its data folder: ${error.why}), so it sent nothing.`
    case 'not-saved':
      return error.link === null
        ? `The run was sent, but this computer could not save the key that deletes it (${error.why}). ${APP_NAME} deleted the run from the server, so no link is left.`
        : `The run is at ${error.link}, but this computer could not save it to its list (${error.why}). ${APP_NAME} cannot delete it, and it stays until its end date.`
    default:
      return shared(error, host)
  }
}

export function deleteErrorText(error: ShareError, host: string): string {
  switch (error.kind) {
    case 'no-connection':
      return `Could not connect to ${host}, so the run is still there. Try again when the server is running.`
    case 'no-answer':
      return `${host} did not answer, so the run may or may not be deleted. Delete it again to be sure.`
    case 'no-key':
      return `${shared(error, host)} The link stays until its end date.`
    case 'not-telltale':
      return `${shared(error, host)} The run was not deleted.`
    case 'not-saved':
      return `The server deleted the run, but this computer could not update its list (${error.why}).`
    default:
      return shared(error, host)
  }
}

export const otherErrorText = shared
