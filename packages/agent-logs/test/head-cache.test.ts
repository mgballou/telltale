import { describe, expect, it } from 'vitest'

import { HeadCache } from '../src/head-cache.js'
import { absPath } from '../src/index.js'

const MIB = 1024 * 1024
const at = (name: string) => absPath(`/home/dev/logs/${name}.jsonl`)
const onDisk = { readRange: () => Promise.resolve(new Uint8Array([9])) }

describe('HeadCache', () => {
  it('answers one read of a kept file, then asks the disk', async () => {
    const cache = new HeadCache()
    cache.keep(at('a'), new Uint8Array([1, 2, 3]))
    expect(await cache.read(onDisk, at('a'), 0, 64)).toEqual(new Uint8Array([1, 2, 3]))
    expect(await cache.read(onDisk, at('a'), 0, 64)).toEqual(new Uint8Array([9]))
  })

  it('has room again once a file is dropped or used', async () => {
    const cache = new HeadCache()
    for (const name of ['a', 'b', 'over']) cache.keep(at(name), new Uint8Array(16 * MIB))
    expect(await cache.read(onDisk, at('over'), 0, 16 * MIB)).toHaveLength(1)

    cache.drop(at('a'))
    cache.drop(at('never-kept'))
    cache.keep(at('e'), new Uint8Array(16 * MIB))
    expect(await cache.read(onDisk, at('a'), 0, 16 * MIB)).toHaveLength(1)
    expect(await cache.read(onDisk, at('e'), 0, 16 * MIB)).toHaveLength(16 * MIB)
    cache.keep(at('f'), new Uint8Array(16 * MIB))
    expect(await cache.read(onDisk, at('f'), 0, 16 * MIB)).toHaveLength(16 * MIB)
  })
})
