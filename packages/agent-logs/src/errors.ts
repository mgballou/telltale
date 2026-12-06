/**
 * Typed errors with static factories. Nothing in this package throws a base
 * error class with a hand-written string.
 *
 * Lifted from `orrery/packages/deciding/src/errors.ts` and trimmed to what
 * a log reader needs. The daemon's errors (paths, prompt slots, config,
 * clock faces, unwritten seams) stay behind.
 */

import type { AbsPath } from './primitives.js'

export abstract class CoreError extends Error {
  abstract readonly kind: string
}

export class InvalidIdentifier extends CoreError {
  readonly kind = 'invalid-identifier'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidIdentifier'
  }

  static empty(what: string): InvalidIdentifier {
    return new InvalidIdentifier(`${what} may not be empty.`)
  }

  static padded(what: string, value: string): InvalidIdentifier {
    return new InvalidIdentifier(
      `${what} may not carry surrounding space: ${JSON.stringify(value)}.`,
    )
  }
}

export class InvalidQuantity extends CoreError {
  readonly kind = 'invalid-quantity'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidQuantity'
  }

  static notFinite(what: string, value: number): InvalidQuantity {
    return new InvalidQuantity(`${what} must be a finite number, got ${String(value)}.`)
  }

  static negative(what: string, value: number): InvalidQuantity {
    return new InvalidQuantity(`${what} may not be negative, got ${String(value)}.`)
  }

  static outOfRange(what: string, value: number, low: number, high: number): InvalidQuantity {
    return new InvalidQuantity(
      `${what} must be within ${String(low)}…${String(high)}, got ${String(value)}.`,
    )
  }

  static notInteger(what: string, value: number): InvalidQuantity {
    return new InvalidQuantity(`${what} must be a whole number, got ${String(value)}.`)
  }
}

/**
 * A truncated **final** line is expected and is dropped on replay. A line that
 * does not parse anywhere else is a hole in the middle of the log, which is
 * not what a crash mid-write produces, so it is a real error.
 */
export class MalformedLogLine extends CoreError {
  readonly kind = 'malformed-log-line'

  private constructor(message: string) {
    super(message)
    this.name = 'MalformedLogLine'
  }

  static unparseable(line: number): MalformedLogLine {
    return new MalformedLogLine(
      `Line ${String(line)} of the log is not JSON, and it is not the last.`,
    )
  }

  static notAnObject(line: number): MalformedLogLine {
    return new MalformedLogLine(
      `Line ${String(line)} of the log parsed to something that is not a record.`,
    )
  }

  static noKind(line: number): MalformedLogLine {
    return new MalformedLogLine(`Line ${String(line)} of the log carries no record kind.`)
  }

  static unknownKind(line: number, kind: string): MalformedLogLine {
    return new MalformedLogLine(
      `Line ${String(line)} of the log names a record kind this does not know: ${JSON.stringify(kind)}.`,
    )
  }

  static invalidShape(line: number, kind: string, detail?: string): MalformedLogLine {
    const suffix = detail === undefined || detail.length === 0 ? '' : ` (${detail})`
    return new MalformedLogLine(
      `Line ${String(line)} of the log has an invalid ${JSON.stringify(kind)} record shape${suffix}.`,
    )
  }
}

export class InvalidPath extends CoreError {
  readonly kind = 'invalid-path'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidPath'
  }

  static notAbsolute(value: string): InvalidPath {
    return new InvalidPath(
      `An absolute path must begin with "/", a drive letter or "\\\\", got ${JSON.stringify(value)}.`,
    )
  }
}

export type FileAccessReason =
  | 'not-found'
  | 'permission-denied'
  | 'not-a-file'
  | 'not-a-directory'
  | 'io'

export class FileAccessError extends CoreError {
  readonly kind = 'file-access'
  readonly reason: FileAccessReason
  readonly path: AbsPath

  private constructor(reason: FileAccessReason, path: AbsPath, message: string) {
    super(message)
    this.name = 'FileAccessError'
    this.reason = reason
    this.path = path
  }

  static notFound(path: AbsPath): FileAccessError {
    return new FileAccessError('not-found', path, `Path not found: ${path}`)
  }

  static permissionDenied(path: AbsPath): FileAccessError {
    return new FileAccessError('permission-denied', path, `Permission denied: ${path}`)
  }

  static notAFile(path: AbsPath): FileAccessError {
    return new FileAccessError('not-a-file', path, `Not a file: ${path}`)
  }

  static notADirectory(path: AbsPath): FileAccessError {
    return new FileAccessError('not-a-directory', path, `Not a directory: ${path}`)
  }

  static io(path: AbsPath, detail?: string): FileAccessError {
    const suffix = detail === undefined || detail.length === 0 ? '' : `: ${detail}`
    return new FileAccessError('io', path, `I/O error at ${path}${suffix}`)
  }

  static of(reason: FileAccessReason, path: AbsPath, detail?: string): FileAccessError {
    switch (reason) {
      case 'not-found':
        return FileAccessError.notFound(path)
      case 'permission-denied':
        return FileAccessError.permissionDenied(path)
      case 'not-a-file':
        return FileAccessError.notAFile(path)
      case 'not-a-directory':
        return FileAccessError.notADirectory(path)
      case 'io':
        return FileAccessError.io(path, detail)
    }
  }
}

/** A run assembler was handed a session or event that does not belong to its run. */
export class RunAssemblyError extends CoreError {
  readonly kind = 'run-assembly'

  private constructor(message: string) {
    super(message)
    this.name = 'RunAssemblyError'
  }

  static notARoot(session: string): RunAssemblyError {
    return new RunAssemblyError(`Session ${session} is a sub-agent, so it cannot root a run.`)
  }

  static notASubAgent(session: string): RunAssemblyError {
    return new RunAssemblyError(`Session ${session} is not a sub-agent, so it cannot join a run.`)
  }

  static otherRun(session: string, root: string, run: string): RunAssemblyError {
    return new RunAssemblyError(`Sub-agent ${session} belongs to run ${root}, not ${run}.`)
  }

  static unknownSession(session: string): RunAssemblyError {
    return new RunAssemblyError(`No session ${session} was added to this run.`)
  }

  static summaryOnly(): RunAssemblyError {
    return new RunAssemblyError(`A run kept in summary mode has no full record; use summarize().`)
  }

  static unsupportedRunner(runner: string): RunAssemblyError {
    return new RunAssemblyError(`No event adapter assembles ${runner} runs yet.`)
  }

  static otherRunner(event: string, run: string): RunAssemblyError {
    return new RunAssemblyError(`A ${event} event cannot join a ${run} run.`)
  }
}
