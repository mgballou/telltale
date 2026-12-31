// One made-up Claude Code run of 2,500 steps, seven of which failed, for the `failures` check.
//
// The failures sit in the first and the last thousand steps and between them. Three in a row are
// one command failing each time it ran. The runner stops once at a limit. Titles, files and
// commands are fictional, and the ids are zeros. The same call gives the same bytes.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const FAILED_RUN = {
  sessionId: '00000000-0000-4000-8000-000000000701',
  steps: 2500,
  /** The number of each failed step, as the table shows it. */
  failed: [12, 640, 641, 642, 1480, 2210, 2490],
  /** The first of the command that failed three times in a row. */
  streakFrom: 640,
  streak: 3,
  limitStops: 1,
} as const

const START = Date.UTC(2026, 10, 18, 9, 0)
const STEP_MS = 9000
const CWD = '/home/dev/projects/example-app'
/** The runner stops at a limit after this step; the next starts as usual. */
const LIMIT_AFTER = 1480

export function failedRunText(): string {
  const { sessionId, steps, failed } = FAILED_RUN
  const isFailed = new Set<number>(failed)
  let n = 0
  const base = (at: number): Record<string, unknown> => {
    n += 1
    return { parentUuid: null, isSidechain: false, userType: 'external', cwd: CWD, sessionId, version: '2.9.0', gitBranch: 'main', entrypoint: 'cli', uuid: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, timestamp: new Date(at).toISOString() }
  }
  const usage = { input_tokens: 3, output_tokens: 120, cache_read_input_tokens: 24_000, cache_creation_input_tokens: 0 }
  const lines: Record<string, unknown>[] = [{ ...base(START), type: 'user', message: { role: 'user', content: 'Move the example app to the new form library.' } }]
  for (let i = 1; i <= steps; i += 1) {
    const at = START + i * STEP_MS
    const id = String(i).padStart(6, '0')
    const bad = isFailed.has(i)
    const command = i >= FAILED_RUN.streakFrom && i < FAILED_RUN.streakFrom + FAILED_RUN.streak ? 'pnpm test forms' : `pnpm lint src/form-${String(i)}.ts`
    const [name, input] =
      bad || i % 3 === 0
        ? (['Bash', { command }] as const)
        : (['Read', { file_path: `${CWD}/src/form-${String(i)}.ts` }] as const)
    const content = bad ? `made-up output of step ${String(i)}\nError: the made-up check failed\n` : `made-up output of step ${String(i)}, 0 errors\n`
    lines.push({ ...base(at), type: 'assistant', requestId: `req_${id}`, message: { model: 'claude-sonnet-5', id: `msg_${id}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name, input }], stop_reason: null, usage } })
    lines.push({ ...base(at + 2000), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content, ...(bad ? { is_error: true } : {}) }] } })
    if (i === LIMIT_AFTER) {
      lines.push({ ...base(at + 4000), type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', message: { model: '<synthetic>', id: 'msg_limit', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'made-up limit message' }] } })
    }
  }
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
}

/** Writes the run into `profile` with a saved source list, so the app reads it and looks for no other logs. */
export function prepareFailedRun(profile: string): void {
  const root = join(profile, 'logs', 'claude')
  const path = join(root, CWD.replaceAll('/', '-'), `${FAILED_RUN.sessionId}.jsonl`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, failedRunText())
  mkdirSync(join(profile, 'config'), { recursive: true })
  const source = { id: '', rootPath: root, runner: 'claude_code', label: 'Sample logs', host: { kind: 'windows' }, addedAt: Date.now(), lastScannedAt: null }
  writeFileSync(join(profile, 'config', 'sources.json'), `${JSON.stringify({ format: 1, sources: [source] }, null, 2)}\n`)
}
