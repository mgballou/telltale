/** The delete guard: nothing outside the storage folder is ever written or removed. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { nodeStorageDisk } from '../../src/node/storage-disk.js'
import type { AbsPath } from '../../src/primitives.js'
import { absPath } from '../../src/primitives.js'
import { removeStoredFile, StorageGuardError } from '../../src/storage/guard.js'

const disk = nodeStorageDisk()
let temp: string
let root: AbsPath
let outside: string

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'agent-logs-guard-'))
  root = absPath(join(temp, 'storage'))
  mkdirSync(join(root, 'home', 'a'), { recursive: true })
  mkdirSync(join(temp, 'outside'))
  outside = join(temp, 'outside', 'keep.jsonl')
  writeFileSync(outside, 'keep me\n')
})

afterEach(() => {
  rmSync(temp, { recursive: true, force: true })
})

const refused = async (target: string): Promise<void> => {
  await expect(removeStoredFile(disk, root, target)).rejects.toThrow(StorageGuardError)
  expect(readFileSync(outside, 'utf8')).toBe('keep me\n')
}

describe('removeStoredFile', () => {
  it('removes a stored file and the folders it leaves empty, and never the storage folder', async () => {
    writeFileSync(join(root, 'home', 'a', 'one.jsonl'), 'x')
    await removeStoredFile(disk, root, 'home/a/one.jsonl')
    expect(existsSync(join(root, 'home'))).toBe(false)
    expect(existsSync(root)).toBe(true)
  })

  it('keeps a folder that still holds a copy', async () => {
    writeFileSync(join(root, 'home', 'a', 'one.jsonl'), 'x')
    writeFileSync(join(root, 'home', 'a', 'two.jsonl'), 'y')
    await removeStoredFile(disk, root, 'home/a/one.jsonl')
    expect(existsSync(join(root, 'home', 'a', 'two.jsonl'))).toBe(true)
  })

  it('refuses ..', async () => {
    await refused('../outside/keep.jsonl')
    await refused('home/../../outside/keep.jsonl')
    await refused('home\\..\\..\\outside\\keep.jsonl')
  })

  it('refuses an absolute path, the storage folder itself and an empty segment', async () => {
    await refused(outside)
    await refused('C:/Windows/system.ini')
    await refused('')
    await refused('.')
    await refused('home//a')
  })

  it('refuses a linked folder that leads out of the storage folder', async () => {
    symlinkSync(join(temp, 'outside'), join(root, 'home', 'link'), 'dir')
    await refused('home/link/keep.jsonl')
  })

  it('refuses a file that is a link to one outside', async () => {
    symlinkSync(outside, join(root, 'home', 'a', 'linked.jsonl'))
    await refused('home/a/linked.jsonl')
    expect(existsSync(join(root, 'home', 'a', 'linked.jsonl'))).toBe(true)
  })

  it('refuses to remove a folder', async () => {
    await refused('home/a')
    expect(existsSync(join(root, 'home', 'a'))).toBe(true)
  })

  it('says nothing about a file already gone', async () => {
    await expect(removeStoredFile(disk, root, 'home/a/gone.jsonl')).resolves.toBeUndefined()
  })
})
