import type { FileAccess } from './file-access.js'
import type { AbsPath } from './primitives.js'

/**
 * The most bytes one scan's head cache holds, over all its sources. Later sources' logs are
 * opened while earlier runs are assembled, so the logs that wait here are many.
 */
const LIMIT_BYTES = 32 * 1024 * 1024

/**
 * Files whose head read took in all of them, kept so assembly need not read them again.
 * Only a head read adds to it; any other read can only take from it.
 */
export class HeadCache {
  readonly #files = new Map<AbsPath, Uint8Array>()
  #held = 0

  /** Keeps a copy of `bytes`, all of `path`, while there is room. */
  keep(path: AbsPath, bytes: Uint8Array): void {
    if (this.#files.has(path) || this.#held + bytes.length > LIMIT_BYTES) return
    // A copy, so nothing larger stays alive behind a view of it.
    this.#files.set(path, new Uint8Array(bytes))
    this.#held += bytes.length
  }

  /** Forgets `path`, whose run did not ask for it. */
  drop(path: AbsPath): void {
    const whole = this.#files.get(path)
    if (whole === undefined) return
    this.#files.delete(path)
    this.#held -= whole.length
  }

  /** `files.readRange`, answered once from the cache when it holds all the read asks for. */
  async read(files: Pick<FileAccess, 'readRange'>, path: AbsPath, offset: number, length: number): Promise<Uint8Array> {
    const whole = this.#files.get(path)
    if (whole !== undefined && offset === 0 && whole.length <= length) {
      this.drop(path)
      return whole
    }
    return files.readRange(path, offset, length)
  }
}
