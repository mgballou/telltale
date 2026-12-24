// Three made-up goals, as the logs Claude Code and Codex would write for them. No real log,
// name, repository or figure.

import { runId } from 'agent-logs'
import type { RunId } from 'agent-logs'

import type { DeliveryGoal } from '../src/reader/delivery-types'

export const RETRY_PR = 'https://github.com/example-org/example-app/pull/41'
export const EXPORT_PR = 'https://github.com/example-org/example-app/pull/52'
const CWD = '/home/dev/projects/example-app'

/** One log, by its path under a source root. */
export interface MadeLog {
  readonly runner: 'claude' | 'codex'
  readonly path: string
  readonly text: string
  readonly runId: RunId
}

interface MadeRun {
  /** The last three digits of its session id. */
  readonly n: string
  readonly start: string
  readonly prompt: string
  /** Each command and what it printed, a minute apart. */
  readonly commands: readonly (readonly [command: string, output: string])[]
  /** False writes a log that holds no token usage. */
  readonly usage?: boolean
}

const linesOf = (records: readonly object[]): string => `${records.map((r) => JSON.stringify(r)).join('\n')}\n`

function claudeLog({ n, start, prompt, commands, usage = true }: MadeRun): MadeLog {
  const session = `00000000-0000-4000-8000-000000000${n}`
  const t0 = Date.parse(start)
  let line = 0
  const record = (seconds: number, type: 'user' | 'assistant', message: object): object => {
    line += 1
    return {
      parentUuid: null, isSidechain: false, userType: 'external', cwd: CWD, sessionId: session, version: '2.9.0', gitBranch: 'work', entrypoint: 'cli',
      uuid: `00000000-0000-4000-9${n}-${String(line).padStart(12, '0')}`, timestamp: new Date(t0 + seconds * 1000).toISOString(), type,
      ...(type === 'assistant' ? { requestId: `req_${n}_${String(line)}` } : {}),
      message,
    }
  }
  const says = (seconds: number, content: object, stop: string): object =>
    record(seconds, 'assistant', {
      model: 'claude-opus-5', id: `msg_${n}_${String(seconds)}`, type: 'message', role: 'assistant', content: [content], stop_reason: stop,
      ...(usage ? { usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } : {}),
    })
  const records = [record(0, 'user', { role: 'user', content: prompt })]
  for (const [i, [command, output]] of commands.entries()) {
    const id = `toolu_${n}_${String(i)}`
    records.push(says(60 * i + 10, { type: 'tool_use', id, name: 'Bash', input: { command } }, 'tool_use'))
    records.push(record(60 * i + 20, 'user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: false }] }))
  }
  records.push(says(60 * commands.length, { type: 'text', text: 'Done.' }, 'end_turn'))
  return { runner: 'claude', path: `-home-dev-projects-example-app/${session}.jsonl`, text: linesOf(records), runId: runId(`claude_code:${session}`) }
}

function codexLog({ n, start, prompt, commands }: MadeRun): MadeLog {
  const session = `00000000-0000-4000-8000-000000000${n}`
  const t0 = Date.parse(start)
  let ordinal = -1
  const line = (seconds: number, type: string, payload: object): object => {
    ordinal += 1
    return { timestamp: new Date(t0 + seconds * 1000).toISOString(), type, ordinal, payload }
  }
  const records = [
    line(0, 'session_meta', { id: session, session_id: session, timestamp: start, cwd: CWD, originator: 'codex_exec', cli_version: '0.160.0', source: 'exec', model_provider: 'openai' }),
    line(0, 'turn_context', { turn_id: 'turn-1', root_turn_id: 'turn-1', cwd: CWD, model: 'gpt-6.2-sol', effort: 'medium' }),
    line(1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }),
  ]
  for (const [i, [command, output]] of commands.entries()) {
    records.push(line(60 * i + 10, 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: command }), call_id: `call-${n}-${String(i)}` }))
    records.push(line(60 * i + 20, 'response_item', { type: 'function_call_output', call_id: `call-${n}-${String(i)}`, output: `Process exited with code 0\nOutput:\n${output}` }))
  }
  records.push(line(60 * commands.length, 'event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'Done.' }))
  const [day = '', time = ''] = start.replace(/\..*|Z$/g, '').split('T')
  return { runner: 'codex', path: `${day.replaceAll('-', '/')}/rollout-${day}T${time.replaceAll(':', '-')}-${session}.jsonl`, text: linesOf(records), runId: runId(`codex:${session}`) }
}

/* (a) a review refuses the change, and nobody follows up */

const writer = claudeLog({
  n: '701',
  start: '2026-11-10T09:00:00Z',
  prompt: 'Add a retry to the upload step.',
  commands: [
    ['git commit -am "Retry the upload"', '[retry 1a2b3c4] Retry the upload\n 1 file changed, 9 insertions(+)'],
    ['git push -u origin retry && gh pr create --fill', ` * [new branch]      retry -> retry\n${RETRY_PR}`],
  ],
})
const refuser = claudeLog({
  n: '702',
  start: '2026-11-10T10:00:00Z',
  prompt: 'Review the open pull request.',
  commands: [[`gh pr review ${RETRY_PR} --request-changes --body "It retries forever."`, '']],
})
export const REFUSED = {
  logs: [writer, refuser],
  goal: { asked: 'Uploads survive a dropped connection', links: [{ kind: 'pull-request', address: RETRY_PR }], records: [] } satisfies DeliveryGoal,
  writer: writer.runId,
  refuser: refuser.runId,
}

/* (b) a fix and a separate check complete (a) */

const fixer = codexLog({
  n: '703',
  start: '2026-11-11T09:00:00Z',
  prompt: 'Stop the upload after three tries.',
  commands: [
    ['git commit -am "Stop after three tries"', '[retry 5d6e7f8] Stop after three tries\n 1 file changed'],
    ['git push', '   1a2b3c4..5d6e7f8  retry -> retry'],
  ],
})
const checker = claudeLog({
  n: '704',
  start: '2026-11-11T11:00:00Z',
  prompt: 'Upload a file over a bad connection with the new build.',
  commands: [['git checkout 5d6e7f8', ''], ['./upload --drop 2 sample.bin', 'uploaded after 3 tries']],
})
export const CORRECTED = {
  /** What (a) lacks. */
  logs: [fixer, checker] as const,
  goal: { ...REFUSED.goal, records: [{ kind: 'use', runId: checker.runId, at: null, result: 'worked', commit: '5d6e7f8' }] } satisfies DeliveryGoal,
  fixer: fixer.runId,
  checker: checker.runId,
}

export function proposedFix(push: string, branch: string, from: string): MadeLog {
  return codexLog({
    n: '703',
    start: '2026-11-11T09:00:00Z',
    prompt: 'Update the upload retry.',
    commands: [
      [`gh pr checkout ${RETRY_PR}`, ''],
      [push, `   ${from}..5d6e7f8  ${branch} -> ${branch}`],
    ],
  })
}

/* (c) usage and links are missing */

const unmetered = claudeLog({
  n: '711',
  start: '2026-11-12T09:00:00Z',
  prompt: 'Add a CSV export.',
  usage: false,
  commands: [
    ['git commit -am "Add CSV export"', '[export 9c8b7a6] Add CSV export\n 1 file changed'],
    ['gh pr create --fill', EXPORT_PR],
    [`gh pr merge ${EXPORT_PR} --squash`, ''],
  ],
})
/** The same branch name and the same request as the run before it, and no address or commit in its log. */
const unlinked = claudeLog({ n: '712', start: '2026-11-12T10:00:00Z', prompt: 'Add a CSV export.', commands: [['git status', 'On branch export']] })
export const UNKNOWN = {
  logs: [unmetered, unlinked],
  goal: { asked: null, links: [{ kind: 'run', runId: unmetered.runId }], records: [] } satisfies DeliveryGoal,
  unlinkedGoal: { asked: null, links: [{ kind: 'run', runId: unlinked.runId }], records: [] } satisfies DeliveryGoal,
  unmetered: unmetered.runId,
  unlinked: unlinked.runId,
}
