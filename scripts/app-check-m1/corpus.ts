// The generated corpus for the `record` check: fictional Claude Code and Codex logs, in the
// formats the package reads, under one folder on the Windows disk. Project names, people,
// prompts and paths are made up; nothing comes from a real log. The same seed writes the
// same files, so two recordings show the same rows.
//
// Two machines, three sources: `dana-mbp` has Claude Code and
// Codex folders, `ci-vm-02` has a Claude Code folder with seven malformed lines.
//
// Runs under Windows Node (inside the `record` check) and imports only `node:` modules.

import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type CorpusRunner = 'claude_code' | 'codex'

export interface CorpusSource {
  readonly label: string
  readonly runner: CorpusRunner
  /** Absolute Windows path of the source folder. */
  readonly root: string
  readonly files: number
  readonly bytes: number
  readonly malformedLines: number
}

export interface CorpusPlan {
  readonly label: string
  readonly runner: CorpusRunner
  /** Folder under the corpus root, as a machine would hold it. */
  readonly folder: readonly string[]
  readonly sessions: number
  readonly malformedLines: number
}

export const CORPUS_PLAN: readonly CorpusPlan[] = [
  { label: 'dana-mbp', runner: 'claude_code', folder: ['dana-mbp', '.claude', 'projects'], sessions: 240, malformedLines: 0 },
  { label: 'dana-mbp', runner: 'codex', folder: ['dana-mbp', '.codex', 'sessions'], sessions: 150, malformedLines: 0 },
  { label: 'ci-vm-02', runner: 'claude_code', folder: ['ci-vm-02', '.claude', 'projects'], sessions: 110, malformedLines: 7 },
]

const PROJECTS = ['atlas-api', 'harbor-web', 'lumen-cli', 'orbit-docs', 'quill-mobile', 'tern-infra']
const PROMPTS = [
  'Add a test for the date parser.',
  'Why does the build fail on the release branch?',
  'Rename the config loader and update its callers.',
  'Make the search box keep its value after a reload.',
  'Split the invoice view into two components.',
  'Write a migration for the new status column.',
]
const TOOLS = ['Read', 'Grep', 'Edit', 'Bash', 'Glob']
const START = Date.UTC(2026, 10, 6, 8, 0, 0) // 6 Nov 2026
const END = Date.UTC(2026, 10, 30, 22, 0, 0) // 30 Nov 2026

/** A small seeded generator (mulberry32), so the corpus is the same every time. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rand() * items.length)]
  if (item === undefined) throw new Error('pick from an empty list')
  return item
}

function uuid(rand: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** A fictional directory listing, repeated to reach `bytes`: stands in for a tool's output. */
function filler(rand: () => number, project: string, bytes: number): string {
  const parts: string[] = []
  let size = 0
  while (size < bytes) {
    const line = `src/${project}/${pick(rand, ['lib', 'views', 'store', 'api', 'util'])}/${pick(rand, ['index', 'parse', 'format', 'state', 'client'])}-${String(Math.floor(rand() * 900 + 100))}.ts\n`
    parts.push(line)
    size += line.length
  }
  return parts.join('')
}

/** File size in bytes, spread like real logs: most small, a few large. */
function fileBytes(rand: () => number): number {
  const r = rand()
  return Math.round(6_000 + 900_000 * r ** 4)
}

function claudeSession(rand: () => number, project: string, startMs: number, bytes: number): { readonly text: string; readonly endMs: number } {
  const session = uuid(rand)
  const cwd = `/home/dana/projects/${project}`
  const lines: string[] = []
  let t = startMs
  let parent: string | null = null
  const turns = 2 + Math.floor(rand() * 6)
  const perTurn = Math.max(200, Math.floor(bytes / turns))
  const usage = (): Record<string, unknown> => ({
    input_tokens: 2 + Math.floor(rand() * 40),
    cache_creation_input_tokens: Math.floor(rand() * 4000),
    cache_read_input_tokens: 20_000 + Math.floor(rand() * 60_000),
    output_tokens: 40 + Math.floor(rand() * 900),
  })
  const base = (uuidValue: string): Record<string, unknown> => ({ parentUuid: parent, isSidechain: false, uuid: uuidValue, timestamp: iso(t), cwd, sessionId: session })
  for (let turn = 0; turn < turns; turn += 1) {
    const u = uuid(rand)
    lines.push(JSON.stringify({ ...base(u), type: 'user', message: { role: 'user', content: pick(rand, PROMPTS) } }))
    parent = u
    t += 2_000 + Math.floor(rand() * 20_000)
    const calls = 1 + Math.floor(rand() * 3)
    for (let call = 0; call < calls; call += 1) {
      const a = uuid(rand)
      const toolId = `toolu_${uuid(rand).replace(/-/g, '').slice(0, 24)}`
      const request = `req_${uuid(rand).replace(/-/g, '').slice(0, 24)}`
      lines.push(
        JSON.stringify({
          ...base(a),
          type: 'assistant',
          requestId: request,
          message: {
            model: 'claude-opus-5',
            id: `msg_${uuid(rand).replace(/-/g, '').slice(0, 24)}`,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'tool_use', id: toolId, name: pick(rand, TOOLS), input: { file_path: `${cwd}/src/index.ts` } }],
            usage: usage(),
          },
        }),
      )
      parent = a
      t += 500 + Math.floor(rand() * 8_000)
      const r = uuid(rand)
      lines.push(
        JSON.stringify({
          ...base(r),
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: filler(rand, project, Math.floor(perTurn / calls)) }] },
        }),
      )
      parent = r
      t += 1_000 + Math.floor(rand() * 15_000)
    }
    const d = uuid(rand)
    lines.push(
      JSON.stringify({
        ...base(d),
        type: 'assistant',
        requestId: `req_${uuid(rand).replace(/-/g, '').slice(0, 24)}`,
        message: {
          model: 'claude-opus-5',
          id: `msg_${uuid(rand).replace(/-/g, '').slice(0, 24)}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'Done. The change is in place and the tests pass.' }],
          usage: usage(),
        },
      }),
    )
    parent = d
    t += 60_000 + Math.floor(rand() * 600_000)
  }
  return { text: `${lines.join('\n')}\n`, endMs: t }
}

function codexSession(rand: () => number, project: string, startMs: number, bytes: number): { readonly id: string; readonly text: string; readonly endMs: number } {
  const id = uuid(rand)
  const cwd = `/home/dana/projects/${project}`
  const lines: string[] = []
  let t = startMs
  let ordinal = 0
  const line = (type: string, payload: Record<string, unknown>): void => {
    lines.push(JSON.stringify({ timestamp: iso(t), type, ordinal, payload }))
    ordinal += 1
  }
  line('session_meta', {
    id,
    session_id: id,
    timestamp: iso(t),
    cwd,
    originator: 'codex_cli',
    cli_version: '0.156.0',
    source: 'cli',
    model_provider: 'openai',
    git: { branch: 'main', commit_hash: '0'.repeat(40), repository_url: `https://example.com/dana/${project}.git` },
    base_instructions: { text: 'Fictional instructions for a generated corpus.' },
  })
  const turns = 1 + Math.floor(rand() * 5)
  const perTurn = Math.max(200, Math.floor(bytes / turns))
  let input = 0
  let output = 0
  for (let turn = 1; turn <= turns; turn += 1) {
    const turnId = `turn-${String(turn).padStart(4, '0')}`
    t += 1_000
    line('turn_context', { turn_id: turnId, cwd, model: 'gpt-5-codex', effort: 'medium', approval_policy: 'never', sandbox_policy: { type: 'workspace-write', network_access: false, writable_roots: [cwd] } })
    const startedAt = Math.floor(t / 1000)
    line('event_msg', { type: 'task_started', turn_id: turnId, started_at: startedAt, model_context_window: 258_400 })
    line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: pick(rand, PROMPTS) }] })
    t += 3_000 + Math.floor(rand() * 10_000)
    const callId = `call-${String(turn).padStart(4, '0')}`
    line('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ cmd: ['ls', '-R', 'src'] }), call_id: callId })
    t += 1_000 + Math.floor(rand() * 5_000)
    line('response_item', { type: 'function_call_output', call_id: callId, output: filler(rand, project, perTurn) })
    input += 1_000 + Math.floor(rand() * 30_000)
    output += 50 + Math.floor(rand() * 1_500)
    const total = { input_tokens: input, cached_input_tokens: Math.floor(input * 0.6), cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: Math.floor(output / 3), total_tokens: input + output }
    line('event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: total, model_context_window: 258_400 }, rate_limits: null })
    t += 2_000 + Math.floor(rand() * 60_000)
    line('event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: 'Done.', started_at: startedAt, completed_at: Math.floor(t / 1000), duration_ms: t - startedAt * 1000, time_to_first_token_ms: 1_800 })
    t += 60_000 + Math.floor(rand() * 900_000)
  }
  return { id, text: `${lines.join('\n')}\n`, endMs: t }
}

const pad = (n: number): string => String(n).padStart(2, '0')

/**
 * Writes the corpus under `root` (removing what an earlier run wrote there) and returns one
 * entry per source. `scale` multiplies the session counts.
 */
export function writeCorpus(root: string, scale = 1): CorpusSource[] {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const out: CorpusSource[] = []
  CORPUS_PLAN.forEach((plan, planIndex) => {
    const rand = seeded(20261201 + planIndex * 7919)
    const dir = join(root, ...plan.folder)
    mkdirSync(dir, { recursive: true })
    const sessions = Math.max(1, Math.round(plan.sessions * scale))
    let bytes = 0
    let malformedLeft = plan.malformedLines
    for (let s = 0; s < sessions; s += 1) {
      const project = pick(rand, PROJECTS)
      const startMs = START + Math.floor(rand() * (END - START))
      const size = fileBytes(rand)
      let file: string
      let text: string
      let endMs: number
      if (plan.runner === 'claude_code') {
        const session = claudeSession(rand, project, startMs, size)
        const projectDir = join(dir, `-home-dana-projects-${project}`)
        mkdirSync(projectDir, { recursive: true })
        file = join(projectDir, `${uuid(rand)}.jsonl`)
        text = session.text
        endMs = session.endMs
      } else {
        const session = codexSession(rand, project, startMs, size)
        const d = new Date(startMs)
        const day = join(dir, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate()))
        mkdirSync(day, { recursive: true })
        const stamp = `${String(d.getUTCFullYear())}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}`
        file = join(day, `rollout-${stamp}-${session.id}.jsonl`)
        text = session.text
        endMs = session.endMs
      }
      if (malformedLeft > 0) {
        text += '{"type":"assistant","message":\n'
        malformedLeft -= 1
      }
      writeFileSync(file, text)
      const when = new Date(Math.min(endMs, END + 86_400_000))
      utimesSync(file, when, when)
      bytes += Buffer.byteLength(text)
    }
    out.push({ label: plan.label, runner: plan.runner, root: dir, files: sessions, bytes, malformedLines: plan.malformedLines })
  })
  return out
}
