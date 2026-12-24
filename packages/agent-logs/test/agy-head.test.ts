import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { AgySummaryRow } from '../src/agy-head.js'
import {
  agyFoldersOf,
  agyHistoryCwds,
  agyHistoryFolders,
  agyLogPathOf,
  agySummariesById,
  compareAgyHeads,
  parseAgyWorkspaceUris,
  pathOfFileUri,
  readAgyHead,
  readAgyHeadFile,
} from '../src/agy-head.js'
import { ABSENT, HEAD_LINES, readFact } from '../src/head.js'
import { readAgySummaries } from '../src/node/agy-head.js'
import { nodeFileAccess } from '../src/node/file-access-node.js'
import { absPath, instant, sessionId } from '../src/primitives.js'

/*
 * Every id, path and name here is invented. Ids are placeholders made almost
 * entirely of zeros, the home is `/home/dev`, and the database is built in a
 * temporary folder by each test. No test opens a real `agy` database.
 */

const ROOT = '00000000-0000-4000-8000-0000000000a1'
const CHILD = '00000000-0000-4000-8000-0000000000a2'
const LOOSE = '00000000-0000-4000-8000-0000000000a3'
const TWIN = '00000000-0000-4000-8000-0000000000a0'

const line = (o: Readonly<Record<string, unknown>>): string => JSON.stringify(o)

/** The first lines of an invented transcript. The first planner line names no model, as real ones often do not. */
const transcript = (prose = 'Plan the change.'): readonly string[] => [
  line({ step_index: 0, source: 'USER', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-20T09:00:05Z', content: prose }),
  line({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-20T09:00:05Z', content: '' }),
  line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-20T09:00:09Z' }),
  line({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-20T09:00:12Z', model: 'gemini-example-pro' }),
  line({ step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-20T09:00:20Z' }),
]

const rootRow: AgySummaryRow = {
  conversationId: ROOT,
  workspaceUris: [
    'file:///home/dev/projects/example%20app',
    'file:///home/dev/projects/example-app.worktrees/feature',
    'file:///home/dev/projects/shared-lib',
  ],
  parentConversationId: '',
  nestingDepth: 0,
  agentName: '',
}

const childRow: AgySummaryRow = {
  conversationId: CHILD,
  workspaceUris: ['file:///home/dev/projects/example%20app'],
  parentConversationId: ROOT,
  nestingDepth: 1,
  agentName: 'research',
}

describe('pathOfFileUri', () => {
  it('strips file:// and decodes encoded characters', () => {
    expect(pathOfFileUri('file:///home/dev/projects/example%20app')).toBe('/home/dev/projects/example app')
    expect(pathOfFileUri('file:///home/dev/caf%C3%A9%20%23one%25')).toBe('/home/dev/café #one%')
    expect(pathOfFileUri('file:///home/dev/projects/')).toBe('/home/dev/projects')
    expect(pathOfFileUri('file:///')).toBe('/')
    expect(pathOfFileUri('file://localhost/home/dev')).toBe('/home/dev')
  })

  it('turns a Windows drive URI into a Windows path, encoded colon or not', () => {
    expect(pathOfFileUri('file:///c%3A/Users/dev/My%20App')).toBe('C:\\Users\\dev\\My App')
    expect(pathOfFileUri('file:///C:/Users/dev/app/')).toBe('C:\\Users\\dev\\app')
    expect(pathOfFileUri('file:///d:')).toBe('D:\\')
    expect(pathOfFileUri('file:///d:/')).toBe('D:\\')
  })

  it('turns a URI with a host into a UNC path', () => {
    expect(pathOfFileUri('file://fileserver/share/dev%20work')).toBe('\\\\fileserver\\share\\dev work')
  })

  it('refuses what is not a file URI of an absolute path', () => {
    expect(pathOfFileUri('/home/dev/app')).toBeNull()
    expect(pathOfFileUri('vscode-remote://wsl+dev/home/dev')).toBeNull()
    expect(pathOfFileUri('file:///home/dev/bad%E0%A4%A')).toBeNull()
    expect(pathOfFileUri('file:///home/dev/app?x=1')).toBeNull()
    expect(pathOfFileUri('file:///home/dev/a%00b')).toBeNull()
  })
})

describe('parseAgyWorkspaceUris', () => {
  it('reads a JSON list of strings, and refuses anything else', () => {
    expect(parseAgyWorkspaceUris('["file:///a","file:///b"]')).toEqual(['file:///a', 'file:///b'])
    expect(parseAgyWorkspaceUris('[]')).toEqual([])
    expect(parseAgyWorkspaceUris('"file:///a"')).toBeNull()
    expect(parseAgyWorkspaceUris('[1]')).toBeNull()
    expect(parseAgyWorkspaceUris('not json')).toBeNull()
  })
})

describe('readAgyHead', () => {
  it('takes cwd from the first of several workspace URIs, and start and model from the lines', () => {
    const head = readAgyHead(rootRow, transcript(), sessionId(ROOT))
    expect(head).toMatchObject({
      runner: 'agy',
      sessionId: ROOT,
      startedAt: readFact(instant(Date.parse('2026-11-20T09:00:05Z'))),
      cwd: readFact(absPath('/home/dev/projects/example app')),
      model: readFact('gemini-example-pro'),
      cliVersion: ABSENT,
      lineage: { kind: 'root' },
      stop: 'complete',
    })
    expect(head.tally.lines).toBe(4)
    expect(head.tally.skipped.size).toBe(0)
  })

  it('names a sub-agent’s parent, root, agent and depth', () => {
    const head = readAgyHead(childRow, transcript(), sessionId(CHILD))
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: readFact(sessionId(ROOT)),
      root: readFact(sessionId(ROOT)),
      agentType: readFact('research'),
      depth: readFact(1),
    })
  })

  it('leaves cwd and lineage absent with no row, whatever paths the prose names', () => {
    const prose = 'Work in /home/dev/projects/example-app, see file:///home/dev/projects/example-app'
    const head = readAgyHead(null, transcript(prose), sessionId(LOOSE))
    expect(head.cwd).toEqual(ABSENT)
    expect(head.lineage).toEqual(ABSENT)
    expect(head.startedAt.kind).toBe('read')
  })

  it('takes cwd from history only when there is no row', () => {
    const fromHistory = absPath('/home/dev/projects/from-history')
    expect(readAgyHead(null, transcript(), sessionId(LOOSE), fromHistory).cwd).toEqual(readFact(fromHistory))
    expect(readAgyHead(rootRow, transcript(), sessionId(ROOT), fromHistory).cwd).toEqual(
      readFact(absPath('/home/dev/projects/example app')),
    )
  })

  it('counts a row it cannot use instead of guessing', () => {
    const odd: AgySummaryRow = {
      conversationId: TWIN,
      workspaceUris: ['https://example.com/repo'],
      parentConversationId: '',
      nestingDepth: 2,
      agentName: '',
    }
    const head = readAgyHead(odd, transcript(), sessionId(LOOSE))
    expect(head.cwd).toEqual(ABSENT)
    expect(head.lineage).toEqual({ kind: 'sub-agent', parent: ABSENT, root: ABSENT, agentType: ABSENT, depth: readFact(2) })
    expect([...head.tally.skipped.keys()].sort()).toEqual([
      'row: names another session',
      'workspace_uris[0]: not a file:// URI of an absolute path',
    ])
    expect(readAgyHead({ ...rootRow, workspaceUris: [] }, [], sessionId(ROOT)).tally.skipped.get('workspace_uris: empty')).toBe(1)
  })

  it('counts unknown types and keys, and malformed lines, without stopping', () => {
    const head = readAgyHead(
      rootRow,
      ['not json', line({ step_index: 0, type: 'NEW_KIND', created_at: '2026-11-20T09:00:00Z', extra: 1 }), ...transcript()],
      sessionId(ROOT),
    )
    expect(head.tally.malformedLines).toBe(1)
    expect(head.tally.unknownTypes.get('NEW_KIND')).toBe(1)
    expect(head.tally.unknownKeys.get('extra')).toBe(1)
    expect(head.startedAt).toEqual(readFact(instant(Date.parse('2026-11-20T09:00:00Z'))))
  })

  it('stops at HEAD_LINES when no line names a model', () => {
    const lines = Array.from({ length: HEAD_LINES + 10 }, (_, i) =>
      line({ step_index: i, type: 'GENERIC', created_at: '2026-11-20T09:00:00Z' }),
    )
    const head = readAgyHead(rootRow, lines, sessionId(ROOT))
    expect(head.stop).toBe('line-limit')
    expect(head.tally.lines).toBe(HEAD_LINES)
    expect(head.model).toEqual(ABSENT)
  })

  it('sorts heads by start, breaking one-second ties on the id', () => {
    const a = readAgyHead(rootRow, transcript(), sessionId(ROOT))
    const b = readAgyHead({ ...rootRow, conversationId: TWIN }, transcript(), sessionId(TWIN))
    const late = readAgyHead(childRow, transcript().slice(2), sessionId(CHILD))
    const none = readAgyHead(null, [], sessionId(LOOSE))
    expect([none, late, a, b].sort(compareAgyHeads).map((h) => h.sessionId)).toEqual([TWIN, ROOT, CHILD, LOOSE])
  })
})

describe('agyHistoryCwds', () => {
  it('keeps only lines that name a conversation, earliest first', () => {
    const cwds = agyHistoryCwds([
      line({ display: 'x', timestamp: 2, workspace: '/home/dev/later', conversationId: LOOSE }),
      line({ display: 'x', timestamp: 1, workspace: '/home/dev/first', conversationId: LOOSE }),
      line({ display: 'x', timestamp: 1, workspace: '/home/dev/no-id' }),
      line({ display: 'x', timestamp: 1, workspace: 'relative', conversationId: CHILD }),
      'not json',
      '',
    ])
    expect([...cwds]).toEqual([[LOOSE, '/home/dev/first']])
  })
})

describe('agyHistoryFolders', () => {
  it('keeps every folder, earliest first, and says when one could not be read', () => {
    const folders = agyHistoryFolders([
      line({ timestamp: 2, workspace: '/home/dev/later', conversationId: LOOSE }),
      line({ workspace: '/home/dev/no-time', conversationId: LOOSE }),
      line({ timestamp: 1, workspace: '/home/dev/first', conversationId: LOOSE }),
      line({ timestamp: 3, workspace: '/home/dev/first', conversationId: LOOSE }),
      line({ timestamp: 1, workspace: 'relative', conversationId: CHILD }),
      `{"conversationId":"${ROOT}","workspace":"/home/dev/cut`,
    ])
    expect(folders.get(sessionId(LOOSE))).toEqual({ cwds: ['/home/dev/first', '/home/dev/later', '/home/dev/no-time'], unread: false })
    expect(folders.get(sessionId(CHILD))).toEqual({ cwds: [], unread: true })
    expect(folders.get(sessionId(ROOT))).toEqual({ cwds: [], unread: true })
  })
})

describe('agyFoldersOf', () => {
  it('joins the row to history, and does not let history stand in for a row with no folder', () => {
    const history = { cwds: [absPath('/home/dev/b')], unread: false }
    const row = { ...rootRow, workspaceUris: ['file:///home/dev/a', 'file:///home/dev/b'] }
    expect(agyFoldersOf(row, history)).toEqual({ cwds: ['/home/dev/a', '/home/dev/b'], unread: false })
    expect(agyFoldersOf({ ...rootRow, workspaceUris: [] }, history)).toEqual({ cwds: ['/home/dev/b'], unread: true })
    expect(agyFoldersOf(null, history)).toEqual(history)
    expect(agyFoldersOf(null, undefined)).toEqual({ cwds: [], unread: false })
  })
})

describe('agyLogPathOf', () => {
  it('reads the session from the brain folder', () => {
    expect(agyLogPathOf(`/home/dev/.gemini/antigravity-cli/brain/${ROOT}/.system_generated/logs/transcript_full.jsonl`)).toEqual({ session: ROOT })
    expect(agyLogPathOf(`C:\\Users\\dev\\.gemini\\antigravity-cli\\brain\\${ROOT}\\.system_generated\\logs\\transcript_full.jsonl`)).toEqual({ session: ROOT })
    expect(agyLogPathOf(`/home/dev/brain/${ROOT}/.system_generated/logs/transcript.jsonl`)).toBeNull()
  })
})

/* ------------------------------------------------------------ the database -- */

/** The `conversation_summaries` table as `agy` creates it (schema only, read 30 Nov 2026). */
const SCHEMA = `CREATE TABLE \`conversation_summaries\` (\`conversation_id\` text,\`title\` text NOT NULL DEFAULT "",\`preview\` text NOT NULL DEFAULT "",\`step_count\` integer NOT NULL DEFAULT 0,\`last_modified_time\` datetime NOT NULL,\`workspace_uris\` text NOT NULL,\`status\` text NOT NULL DEFAULT "",\`source\` text NOT NULL DEFAULT "",\`project_id\` text NOT NULL DEFAULT "",\`agent_name\` text NOT NULL DEFAULT "",\`parent_conversation_id\` text NOT NULL DEFAULT "",\`nesting_depth\` integer NOT NULL DEFAULT 0,\`battle_id\` text NOT NULL DEFAULT "",\`winning_conversation_id\` text NOT NULL DEFAULT "",\`not_fully_idle\` numeric NOT NULL DEFAULT false,\`killed\` numeric NOT NULL DEFAULT false,\`last_user_input_time\` datetime NOT NULL,\`last_user_input_step_index\` integer NOT NULL DEFAULT -1,\`app_data_dir\` text NOT NULL DEFAULT "",\`raw_summary\` blob,\`group_id\` text NOT NULL DEFAULT "",PRIMARY KEY (\`conversation_id\`))`

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'agent-logs-agy-'))

/** A tiny invented database in WAL mode, as `agy` keeps its own. Left open so the `-wal` file stays. */
function buildDatabase(dir: string): { readonly path: string; readonly writer: DatabaseSync } {
  const path = join(dir, 'conversation_summaries.db')
  const writer = new DatabaseSync(path)
  writer.exec('PRAGMA journal_mode = WAL')
  writer.exec(SCHEMA)
  const insert = writer.prepare(
    'INSERT INTO conversation_summaries (conversation_id, last_modified_time, last_user_input_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const at = '2026-11-20 09:00:00+00:00'
  insert.run(ROOT, at, at, JSON.stringify(rootRow.workspaceUris), '', 0, '')
  insert.run(CHILD, at, at, JSON.stringify(childRow.workspaceUris), ROOT, 1, 'research')
  insert.run(TWIN, at, at, JSON.stringify(['file:///c%3A/Users/dev/My%20App']), '', 0, '')
  insert.run('00000000-0000-4000-8000-0000000000a4', at, at, 'not a list', '', 0, '')
  return { path, writer }
}

const digest = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

describe('readAgySummaries', () => {
  it('reads every row of a WAL database without writing to it', async () => {
    const dir = await scratch()
    const { path, writer } = buildDatabase(dir)
    const wal = digest(`${path}-wal`)
    try {
      const read = readAgySummaries(path)
      expect(read.kind).toBe('read')
      if (read.kind !== 'read') return
      expect(read.rows).toEqual([
        { ...rootRow, conversationId: TWIN, workspaceUris: ['file:///c%3A/Users/dev/My%20App'] },
        rootRow,
        childRow,
        { conversationId: '00000000-0000-4000-8000-0000000000a4', workspaceUris: [], parentConversationId: '', nestingDepth: 0, agentName: '' },
      ])
      expect([...read.skipped]).toEqual([['workspace_uris: not a JSON list of strings', 1]])
      expect(digest(`${path}-wal`)).toBe(wal)
    } finally {
      writer.close()
    }
  })

  it('leaves the file byte for byte as it was', async () => {
    const dir = await scratch()
    const { path, writer } = buildDatabase(dir)
    writer.close()
    const before = digest(path)
    expect(readAgySummaries(path).kind).toBe('read')
    expect(digest(path)).toBe(before)
  })

  it('says why when there is no database, or no table', async () => {
    const dir = await scratch()
    const missing = readAgySummaries(join(dir, 'conversation_summaries.db'))
    expect(missing.kind).toBe('unread')

    const empty = join(dir, 'empty.db')
    new DatabaseSync(empty).close()
    const noTable = readAgySummaries(empty)
    expect(noTable.kind).toBe('unread')
    if (noTable.kind === 'unread') expect(noTable.why).toMatch(/no such table/)
  })
})

describe('readAgyHeadFile', () => {
  it('reads heads end to end from a brain folder and its database', async () => {
    const root = await scratch()
    const { path, writer } = buildDatabase(root)
    const transcriptOf = async (id: string): Promise<string> => {
      const logs = join(root, 'brain', id, '.system_generated', 'logs')
      await mkdir(logs, { recursive: true })
      const file = join(logs, 'transcript_full.jsonl')
      await writeFile(file, `${transcript().join('\n')}\n`)
      return file
    }
    try {
      const read = readAgySummaries(path)
      if (read.kind !== 'read') throw new Error(read.why)
      const rows = agySummariesById(read.rows)
      const files = nodeFileAccess()

      const child = await readAgyHeadFile(files, absPath(await transcriptOf(CHILD)), rows)
      expect(child.kind === 'head' && child.head.lineage.kind === 'sub-agent' && child.head.lineage.parent).toEqual(
        readFact(sessionId(ROOT)),
      )

      const windows = await readAgyHeadFile(files, absPath(await transcriptOf(TWIN)), rows)
      expect(windows.kind === 'head' && windows.head.cwd).toEqual(readFact(absPath('C:\\Users\\dev\\My App')))

      const loose = await readAgyHeadFile(files, absPath(await transcriptOf(LOOSE)), rows)
      expect(loose.kind === 'head' && loose.head.cwd).toEqual(ABSENT)

      const elsewhere = await readAgyHeadFile(files, absPath(join(root, 'notes.jsonl')), rows)
      expect(elsewhere.kind).toBe('unread')
    } finally {
      writer.close()
    }
  })
})

describe('these fixtures are invented', () => {
  it('names no real user, home or id', () => {
    const text = readFileSync(fileURLToPath(import.meta.url), 'utf8')
    const home = homedir()
    if (home !== '/home/dev') expect(text.includes(home)).toBe(false)
    const user = userInfo().username
    if (user !== 'dev') expect(new RegExp(`/(?:home|Users)/${user}\\b`).test(text)).toBe(false)
    const ids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(id).toMatch(/^00000000-0000-4000-8000-0000000000[0-9a-f]{2}$/)
  })
})
