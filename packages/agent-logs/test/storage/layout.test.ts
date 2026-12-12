/** Where a copy lands under the storage folder: relative to the home it came from. */

import { describe, expect, it } from 'vitest'

import { absPath, sourceId } from '../../src/primitives.js'
import { storedPathOf } from '../../src/storage/layout.js'

const homes = [
  { folder: 'home', path: absPath('/home/dev') },
  { folder: 'wsl-ubuntu', path: absPath('\\\\wsl.localhost\\ubuntu\\home\\dev') },
]
const id = sourceId('src-1')
const at = (path: string, root: string): string => storedPathOf(absPath(path), { id, rootPath: absPath(root) }, homes)

describe('storedPathOf', () => {
  it('keeps the layout below $HOME', () => {
    expect(at('/home/dev/.claude/projects/-slug/a.jsonl', '/home/dev/.claude/projects')).toBe('home/.claude/projects/-slug/a.jsonl')
    expect(at('/home/dev/.codex/sessions/2026/11/20/r.jsonl', '/home/dev/.codex/sessions')).toBe('home/.codex/sessions/2026/11/20/r.jsonl')
  })

  it('keeps a distro home apart from the machine home', () => {
    const root = '\\\\wsl.localhost\\ubuntu\\home\\dev\\.claude\\projects'
    expect(at(`${root}\\-slug\\a.jsonl`, root)).toBe('wsl-ubuntu/.claude/projects/-slug/a.jsonl')
  })

  it('compares a Windows home without case, and keeps the file’s own spelling below it', () => {
    const win = [{ folder: 'home', path: absPath('C:\\Users\\Dev') }]
    expect(storedPathOf(absPath('c:\\users\\dev\\.codex\\sessions\\R.jsonl'), { id, rootPath: absPath('c:\\users\\dev\\.codex\\sessions') }, win)).toBe(
      'home/.codex/sessions/R.jsonl',
    )
  })

  it('compares a POSIX home with case', () => {
    expect(at('/home/Dev/logs/a.jsonl', '/home/Dev/logs')).toBe('sources/src-1/a.jsonl')
  })

  it('puts a folder outside every home under its source', () => {
    expect(at('/mnt/ci/claude/-slug/a.jsonl', '/mnt/ci/claude')).toBe('sources/src-1/-slug/a.jsonl')
    // A sibling that only shares the home's spelling is not inside it.
    expect(at('/home/developer/logs/a.jsonl', '/home/developer/logs')).toBe('sources/src-1/a.jsonl')
  })

  it('refuses a path that would climb out of its folder', () => {
    expect(() => at('/home/dev/../../etc/passwd', '/home/dev')).toThrow(/outside the storage folder/)
    expect(() => at('/mnt/ci/../x', '/mnt/ci')).toThrow(/outside the storage folder/)
  })
})
