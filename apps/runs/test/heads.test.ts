import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, FileAccessError } from 'agent-logs'
import type { DirEntry, FileAccess } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { describe, expect, it } from 'vitest'

import { readFolderHeads, walkFolder } from '../src/reader/heads'
import type { HeadProgress } from '../src/reader/heads'

const HEAD_FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'head')
const claudeRoot = absPath(join(HEAD_FIXTURES, 'claude-projects'))
const codexRoot = absPath(join(HEAD_FIXTURES, 'codex-sessions'))

let clock = 0
const now = (): number => (clock += 5)

describe('readFolderHeads', () => {
  it('counts Claude Code logs and their heads, as the scratch report does', async () => {
    const progress: HeadProgress[] = []
    const heads = await readFolderHeads(nodeFileAccess(), { path: claudeRoot, runner: 'claude_code' }, now, (p) => {
      progress.push(p)
    })
    // Two sessions and two sub-agent logs; the `.meta.json` files are not logs.
    expect(heads).toMatchObject({ files: 4, headsRead: 4, headsUnread: 0, subAgentHeads: 2 })
    expect(heads.elapsedMs).toBeGreaterThan(0)
    expect(progress.at(-1)).toEqual({ found: 4, done: 4 })
  })

  it('counts Codex rollouts', async () => {
    const heads = await readFolderHeads(nodeFileAccess(), { path: codexRoot, runner: 'codex' }, now)
    expect(heads).toMatchObject({ files: 4, headsRead: 4, headsUnread: 0 })
  })

  it('counts agy .jsonl files only, with no heads yet', async () => {
    const heads = await readFolderHeads(nodeFileAccess(), { path: claudeRoot, runner: 'agy' }, now)
    expect(heads).toMatchObject({ files: 4, headsRead: 0, headsUnread: 0, subAgentHeads: 0 })
  })
})

describe('walkFolder', () => {
  const refusing = (refused: string): FileAccess => {
    const inner = nodeFileAccess()
    return {
      ...inner,
      list(dir): Promise<readonly DirEntry[]> {
        if (dir.endsWith(refused)) return Promise.reject(FileAccessError.permissionDenied(dir))
        return inner.list(dir)
      },
    }
  }

  it('fails when the source folder itself is refused', async () => {
    await expect(walkFolder(refusing('claude-projects'), claudeRoot)).rejects.toMatchObject({
      reason: 'permission-denied',
    })
  })

  it('skips a refused folder below the root, as the scratch report does', async () => {
    const all = await walkFolder(nodeFileAccess(), claudeRoot)
    const some = await walkFolder(refusing('subagents'), claudeRoot)
    expect(some.length).toBeLessThan(all.length)
    expect(some.every((f) => !f.relative.includes('/subagents/'))).toBe(true)
  })
})
