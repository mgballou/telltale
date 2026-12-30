import { describe, expect, it } from 'vitest'

import type { SessionFile } from '../../src/assemble/index.js'
import { RunAssembler } from '../../src/assemble/run-assembler.js'
import { scriptOf } from '../../src/assemble/codex-script.js'
import { parseClaudeLine } from '../../src/events/claude.js'
import { parseCodexLine } from '../../src/events/codex.js'
import { readClaudeHead } from '../../src/claude-head.js'
import { readCodexHead } from '../../src/codex-head.js'
import { exitFailed } from '../../src/exit-rule.js'
import { absPath, instant, projectId, sessionId, sourceId } from '../../src/primitives.js'

/** Codex `exec` scripts, one short made-up rollout for each case. */
const REPO = '/home/dev/projects/example-app'
const PULL = 'https://github.com/example/example-app/pull/12'
const ID = sessionId('00000000-0000-4000-8000-0000000000f3')
const T0 = Date.parse('2026-12-04T10:00:00Z')

type Row = readonly [seconds: number, type: string, payload: Readonly<Record<string, unknown>>]

const meta: Row = [0, 'session_meta', { id: ID, cwd: REPO }]
const turn = (s: number, id: string): Row => [s, 'event_msg', { type: 'task_started', turn_id: id }]
const exec = (s: number, id: string, input: string): Row => [s, 'response_item', { type: 'custom_tool_call', name: 'exec', call_id: id, input }]
const out = (s: number, id: string, status: string, text: string): Row => [
  s, 'response_item',
  { type: 'custom_tool_call_output', call_id: id, output: [`${status}\nWall time 1.0 seconds\nOutput:\n`, text].map((t) => ({ type: 'input_text', text: t })) },
]
const usage = (s: number, id: string, output: number): Row => [s, 'token_usage_record', { response_id: id, usage: { input_tokens: 100, output_tokens: output } }]
const item = (s: number, body: Readonly<Record<string, unknown>>, startedAt = s, turnId = 't1'): Row => [
  s, 'event_msg',
  { type: 'item_completed', turn_id: turnId, item: body, started_at_ms: T0 + startedAt * 1000, completed_at_ms: T0 + s * 1000 },
]
const ran = (id: string, cmd: string, exit = 0, output = ''): Readonly<Record<string, unknown>> => ({
  type: 'CommandExecution', id, command: ['/bin/zsh', '-lc', cmd], cwd: REPO, source: 'unified_exec_startup',
  status: exit === 0 ? 'completed' : 'failed', exit_code: exit, aggregated_output: output,
})

function read(...rows: readonly Row[]) {
  const missing = { kind: 'missing', why: 'made up' } as const
  const head = { sessionId: ID, lineage: { kind: 'root' }, cwd: { kind: 'read', value: absPath(REPO) }, model: missing, startedAt: missing }
  const file = { runner: 'codex', path: absPath('/home/dev/run.jsonl'), mtimeMs: instant(T0) }
  const session = { head, file } as unknown as SessionFile
  const run = new RunAssembler(session, {
    sourceId: sourceId('local'), sourceLabel: 'This PC', keep: 'full',
    project: { id: projectId('example-app'), name: 'example-app', repoRoot: absPath(REPO), worktreePaths: [], galaxyCenter: { x: 0, y: 0 }, galaxyRadius: 1 },
  })
  for (const [i, [s, type, payload]] of [meta, turn(0, 't1'), ...rows].entries()) {
    const line = parseCodexLine(JSON.stringify({ timestamp: new Date(T0 + s * 1000).toISOString(), type, ordinal: i, payload }), i + 1)
    if (line.kind !== 'record') throw new Error(`line ${String(i)} is ${line.kind}`)
    run.addCodexEvent(ID, line.event)
  }
  run.endFile(ID)
  const { steps } = run.finish()
  expect(run.tokenCheck().holds).toBe(true)
  const entry = run.summarize([])
  expect(entry.stepCount).toBe(steps.length)
  return {
    entry, steps,
    shown: steps.map((s) => `${s.isError ? '✗' : '✓'} ${s.category === 'Command' ? s.command : s.summary}`),
    marks: entry.delivery?.marks.map((m) => m.kind),
  }
}

describe('a script the log keeps no record of', () => {
  it('shows each call written in it, from literal arguments alone', () => {
    const script = [
      'const cmd = "git push";',
      'await tools.exec_command({ cmd: "pnpm lint", workdir: `/home/dev/projects/other` });',
      'await tools.exec_command({ cmd });',
      'await tools.apply_patch("*** Begin Patch\\n*** Add File: a.ts\\n+one\\n*** End Patch");',
      'await tools.view_image({ path: "shot.png" });',
    ].join('\n')
    const { steps, shown, entry, marks } = read(exec(1, 'c1', script), usage(2, 'r1', 40), out(3, 'c1', 'Script completed', 'done'))
    expect(shown).toEqual(['✓ pnpm lint', '✓ tools.exec_command({ cmd })', '✓ edit a.ts', '✓ view_image shot.png'])
    expect(steps[0]).toMatchObject({ folder: '/home/dev/projects/other' })
    expect(steps[1]).not.toHaveProperty('folder')
    expect(entry.filesTouched).toEqual([`${REPO}/a.ts`, `${REPO}/shot.png`])
    expect(steps.map((s) => s.tokenShareTotal)).toEqual([35, 35, 35, 35])
    expect(marks).toEqual([])
  })

  it('keeps the script itself when no call in it can be read', () => {
    const script = 'const run = tools[pick()];\ntext(await run({ cmd: "gh pr merge https://github.com/example/example-app/pull/12" }));'
    const { shown, marks } = read(exec(1, 'c1', script), out(2, 'c1', 'Script failed', 'Script error:\nno such tool'))
    expect(shown).toEqual([`✗ ${script}`])
    expect(marks).toEqual([])
  })

  it('takes a delivery mark only from a lone call that surely ran', () => {
    const command = `gh pr merge ${PULL}`
    const marksOf = (script: string, status = 'Script completed') => read(exec(1, 'c1', script), out(2, 'c1', status, '')).marks
    const call = `await tools.exec_command({ cmd: "${command}" })`
    expect(marksOf(`const r = ${call};\ntext(r.output);`)).toEqual(['merged'])
    expect(marksOf(`text((${call}).output);`)).toEqual(['merged'])
    for (const script of [
      `if (ok) ${call};`,
      `if (ok) { ${call}; }`,
      `const r = ok && ${call};`,
      `const go = async () => ${call};`,
      `if (!ok) exit();\n${call};`,
      `const note = "x"; // ${call}`,
      `await tools.exec_command({ cmd: "${command}", ...more });`,
      `${call};\nawait tools.exec_command({ cmd: "ls" });`,
    ]) {
      expect(marksOf(script), script).toEqual([])
    }
    expect(marksOf(`${call};`, 'Script failed')).toEqual([])
  })

  it('takes no mark from a call behind a condition, however its result is kept', () => {
    const marksOf = (script: string) => read(exec(1, 'c1', script), out(2, 'c1', 'Script completed', '')).marks
    const call = `await tools.exec_command({ cmd: "gh pr merge ${PULL}" })`
    for (const script of [
      `let r; if (ok) r = ${call};`,
      `let r;\nif (ok)\n  r = ${call};`,
      `let r; if (dry) { text("dry"); } else r = ${call};`,
      `let r; for (const x of []) r = ${call};`,
      `let r; for (let i = 0; i < 0; r = ${call}) {}`,
      `let r; ok || (r = ${call});`,
      `let r; const go = async () => { return 1 }, stop = ok && (r = ${call});`,
      `if (ok) var { output } = ${call};`,
      `const box = {}; if (ok) box.let = ${call};`,
      `const f = ok && async function () {} (${call});`,
    ]) {
      expect(marksOf(script), script).toEqual([])
    }
    for (const script of [
      `let r;\nr = ${call};`,
      `const { output } = ${call};\ntext(output);`,
      `const dir = "/tmp"\nconst r = ${call}`,
      `if (dry) { text("dry"); }\nconst r = ${call};`,
      `tools.exec_command({ cmd: "gh pr merge ${PULL}" });`,
    ]) {
      expect(marksOf(script), script).toEqual(['merged'])
    }
  })

  it('takes no mark from a call it can only see by misreading a pattern', () => {
    const quoted = `"; await tools.exec_command({ cmd: 'gh pr merge ${PULL}' }); "`
    for (const script of [
      `const has = (x) => /"/.test(x); const note = ${quoted};`,
      `const has = (x) => { return /"/.test(x) }; const note = ${quoted};`,
      `const n = 1; if (n) /"/.test(n); const note = ${quoted};`,
      `const f = (x) => { if (x) /}/.test(x); await tools.exec_command({ cmd: "gh pr merge ${PULL}" }); };`,
    ]) {
      expect(read(exec(1, 'c1', script), out(2, 'c1', 'Script completed', '')).marks, script).toEqual([])
    }
  })

  it('takes no mark from a call whose arguments it cannot all read', () => {
    const script = `await tools.exec_command({ cmd: "gh pr merge ${PULL}", workdir: dir });`
    expect(read(exec(1, 'c1', script), out(2, 'c1', 'Script completed', '')).marks).toEqual([])
  })

  it('reads the exit a lone call’s script prints', () => {
    const readOf = (script: string, printed: string, cmd = `gh pr merge ${PULL}`) =>
      read(exec(1, 'c1', `const r = await tools.exec_command({ cmd: "${cmd}" }); ${script}`), out(2, 'c1', 'Script completed', printed))
    const failed = { chunk_id: 'a1', exit_code: 1, output: 'not mergeable' }
    for (const [script, printed] of [
      ['text(JSON.stringify(r));', JSON.stringify(failed)],
      ['text(r);', JSON.stringify(failed, null, 2)],
      ['text("merge: " + JSON.stringify(r)); text(r.output);', `merge: ${JSON.stringify(failed)}\nnot mergeable`],
      ['text({ exit_code: r.exit_code, said: r.output });', '{"exit_code":1,"said":"not mergeable"}'],
      ['text(r);', '{"exit_code":1,"output":"cut sho'],
    ] as const) {
      const { shown, steps, marks } = readOf(script, printed)
      expect(shown, script).toEqual([`✗ gh pr merge ${PULL}`])
      expect(steps[0], script).toMatchObject({ exitCode: 1 })
      expect(marks, script).toEqual([])
    }
    const merged = readOf('text(JSON.stringify(r));', '{"exit_code":0,"output":""}')
    expect(merged.entry.delivery?.marks).toMatchObject([{ kind: 'merged', confirmed: true }])
    // The file the command printed names an exit; the command's own is not shown.
    expect(readOf('text(r.output);', '{"exit_code":1}', 'cat last-run.json').shown).toEqual(['✓ cat last-run.json'])
  })

  it('blames no command for a failed script that holds several', () => {
    const script = 'await Promise.all([tools.exec_command({ cmd: "pnpm lint" }), tools.exec_command({ cmd: "pnpm test" })]);'
    const { shown, steps } = read(exec(1, 'c1', script), usage(2, 'r1', 50), out(3, 'c1', 'Script failed', 'Script error:\nno'))
    expect(shown).toEqual(['✓ pnpm lint', '✓ pnpm test', '✗ the script failed'])
    expect(steps.reduce((sum, s) => sum + s.tokenShareTotal, 0)).toBe(150)
  })

  it('blames no poll for a failed script whose command has a record', () => {
    const script = 'await tools.exec_command({ cmd: "pnpm test" }); await tools.write_stdin({ session_id: 7, chars: "" });'
    const { steps } = read(exec(1, 'c1', script), item(2, ran('i1', 'pnpm test')), out(3, 'c1', 'Script failed', 'Script error:\nno'))
    expect(steps.map((s) => [s.callId, s.isError])).toEqual([['c1:1', false], ['i1', false], ['c1:failed', true]])
  })

  it('takes a command its script ran again and again as failed when one run failed', () => {
    const script = 'for (const n of [1, 2]) { const r = await tools.exec_command({ cmd: "pnpm test" }); text(JSON.stringify(r)); }'
    const printed = '{"exit_code":0,"output":""}\n{"exit_code":2,"output":"FAIL"}'
    expect(read(exec(1, 'c1', script), out(2, 'c1', 'Script completed', printed)).steps[0]).toMatchObject({ isError: true, exitCode: 2 })
  })

  it('takes back the failed script’s own step when a late record names the action that failed', () => {
    const script = 'await Promise.all([tools.exec_command({ cmd: "pnpm lint" }), tools.exec_command({ cmd: "pnpm test" })]);'
    const refused = { type: 'CommandExecution', id: 'i2', command: ['pnpm', 'test'], cwd: REPO, status: 'declined', exit_code: -1 }
    const { shown } = read(exec(1, 'c1', script), out(3, 'c1', 'Script failed', 'Script error:\nno'), item(4, ran('i1', 'pnpm lint'), 1.5), item(5, refused, 1.6))
    expect(shown).toEqual(['✓ pnpm lint', '✗ pnpm test'])
  })

  it('reads a shell command that writes a script to a file as that command', () => {
    const shell = `cat > merge.mjs <<'EOF'\nconst a = 1;\nawait tools.exec_command({ cmd: "gh pr merge ${PULL}" });\nEOF`
    for (const text of [shell, `let n=1\n${shell}`, `# don't run it\nnode -e 'await tools.exec_command({ cmd: "gh pr merge ${PULL}" });'`]) {
      const { shown, marks } = read(exec(1, 'c1', text), out(2, 'c1', 'Exit code: 0', ''))
      expect(shown).toEqual([`✓ ${text}`])
      expect(marks).toEqual([])
    }
  })

  it('still reads plain shell text as one command, with its marks', () => {
    const { shown, marks } = read(exec(1, 'c1', `git status\ngh pr merge ${PULL}`), out(2, 'c1', 'Exit code: 0', ''))
    expect(shown).toEqual([`✓ git status\ngh pr merge ${PULL}`])
    expect(marks).toEqual(['merged'])
    for (const shell of ['for f in *.{a,b}; do ls "$f"; done', 'if (cd src); then ls; fi', 'tools.sh check', 'try {a,b}']) {
      expect(scriptOf(shell), shell).toBeNull()
    }
  })
})

describe('a script the log has records of', () => {
  const push = 'To github.com:example/example-app.git\n   0f1e2d3..1a2b3c4  feat -> feat\n'

  it('leaves no mark for a command that failed', () => {
    const { shown, marks } = read(
      exec(1, 'c1', 'for (const cmd of list) await tools.exec_command({ cmd });'),
      item(2, ran('i1', 'git push', 1, 'error: failed to push some refs\n')),
      item(3, ran('i2', 'gh pr create --fill', 1, `a pull request already exists:\n${PULL}\n`)),
      item(4, ran('i3', `gh pr merge ${PULL}`, 1, 'not mergeable\n')),
      out(5, 'c1', 'Script completed', ''),
    )
    expect(shown).toEqual(['✗ git push', '✗ gh pr create --fill', `✗ gh pr merge ${PULL}`])
    expect(marks).toEqual([])
  })

  it('trusts the exit, which a script need not print', () => {
    const { entry } = read(exec(1, 'c1', 'await go();'), item(2, ran('i1', `gh pr merge ${PULL}`)), out(3, 'c1', 'Script completed', ''))
    expect(entry.delivery?.marks).toMatchObject([{ kind: 'merged', confirmed: true }])
  })

  it('replaces what it read from the script when the record comes after the output', () => {
    const call = 'await tools.exec_command({ cmd: "git push" });'
    const rows = [
      exec(1, 'c1', call), usage(2, 'r1', 40), out(3, 'c1', 'Script completed', push),
      turn(4, 't2'),
      exec(5, 'c2', 'await tools.write_stdin({ session_id: 7, chars: "" });'), usage(6, 'r2', 60),
    ]
    expect(read(...rows).marks).toEqual(['pushed'])
    const { shown, steps, marks, entry } = read(...rows, item(9, ran('i1', 'git push', 0, push), 1.5), out(10, 'c2', 'Script completed', push))
    expect(shown).toEqual(['✓ git push', '✓ '])
    expect(steps.map((s) => [s.callId, s.tokenShareTotal, s.duration])).toEqual([['i1', 140, 7500], ['c2', 160, 5000]])
    expect(marks).toEqual(['pushed'])
    expect(entry.toolCounts.Command).toBe(2)
  })

  it('keeps one look at a pull request when a late record replaces the script’s', () => {
    const view = `gh pr view ${PULL}`
    const rows = [exec(1, 'c1', `await tools.exec_command({ cmd: "${view}" });`), out(2, 'c1', 'Script completed', '')]
    expect(read(...rows, item(3, ran('i1', view), 1.5)).marks).toEqual(['looked'])
  })

  it('joins a record to the script that has its command, not a newer one', () => {
    const { steps } = read(
      exec(1, 'c1', 'await tools.exec_command({ cmd: "sleep 5 && ls" });'), usage(2, 'r1', 10), out(3, 'c1', 'Script running with cell ID 1', ''),
      exec(4, 'c2', 'await tools.exec_command({ cmd: "pwd" });'), usage(5, 'r2', 20),
      item(6, ran('i2', 'pwd'), 4.5), out(7, 'c2', 'Script completed', ''), item(8, ran('i1', 'sleep 5 && ls'), 4.2),
    )
    expect(steps.map((s) => [s.callId, s.tokenShareTotal])).toEqual([['i1', 110], ['i2', 120]])
  })

  describe('stamped just before its script', () => {
    const early = (id: string, cmd: string, startedAt: number, exit = 0): Row => item(6, ran(id, cmd, exit), startedAt)
    const merge = `gh pr merge ${PULL}`

    it('joins that script by its command, and shows a failure once', () => {
      const { shown, steps, marks } = read(
        exec(1, 'c1', 'await tools.exec_command({ cmd: "ls" });'), usage(2, 'r1', 10), item(2, ran('i1', 'ls'), 1.5), out(3, 'c1', 'Script completed', ''),
        exec(5, 'c2', `await tools.exec_command({ cmd: "${merge}" });`), usage(5, 'r2', 20), early('i2', merge, 4.998, 1), out(7, 'c2', 'Script completed', ''),
      )
      expect(shown).toEqual(['✓ ls', `✗ ${merge}`])
      expect(steps.map((s) => s.tokenShareTotal)).toEqual([110, 120])
      expect(marks).toEqual([])
    })

    it('joins it when the command is held in a variable, for the script before had ended', () => {
      for (const startedAt of [4.998, 3.5]) {
        const { shown, steps } = read(
          exec(1, 'c1', 'await tools.exec_command({ cmd: "ls" });'), usage(2, 'r1', 10), item(2, ran('i1', 'ls'), 1.5), out(3, 'c1', 'Script completed', ''),
          exec(5, 'c2', 'await tools.exec_command({ cmd });'), usage(5, 'r2', 20), early('i2', 'pwd', startedAt, 1), out(7, 'c2', 'Script completed', ''),
        )
        expect(shown).toEqual(['✓ ls', '✗ pwd'])
        expect(steps.map((s) => s.tokenShareTotal)).toEqual([110, 120])
      }
    })

    it('joins the script with its command however late that was stamped', () => {
      const { shown, steps, marks } = read(
        exec(1, 'c1', 'await go();'), usage(2, 'r1', 10), item(2, ran('i1', 'ls'), 1.5), out(3, 'c1', 'Script running with cell ID 1', ''),
        exec(5, 'c2', `await tools.exec_command({ cmd: "${merge}" });`), usage(5, 'r2', 20), early('i2', merge, 3.5, 1), out(7, 'c2', 'Script completed', ''),
      )
      expect(shown).toEqual(['✓ ls', `✗ ${merge}`])
      expect(steps.map((s) => s.tokenShareTotal)).toEqual([110, 120])
      expect(marks).toEqual([])
    })

    it('joins it while the script before still runs, but not to a script that only polls', () => {
      const tokens = (second: string) => read(
        exec(1, 'c1', 'await go();'), usage(2, 'r1', 10), item(2, ran('i1', 'ls'), 1.5), out(3, 'c1', 'Script running with cell ID 1', ''),
        exec(5, 'c2', second), usage(5, 'r2', 20), early('i2', 'pwd', 4.998),
      ).steps.find((s) => s.callId === 'i2')?.tokenShareTotal
      expect(tokens('await tools.exec_command({ cmd });')).toBe(120)
      expect(tokens('await tools.write_stdin({ session_id: 7, chars: "" });')).toBe(55)
    })
  })

  it('shows a running script’s calls until its first record', () => {
    const { shown, steps } = read(exec(1, 'c1', 'await tools.exec_command({ cmd: "pnpm test" });'))
    expect(shown).toEqual(['✓ pnpm test'])
    expect(steps[0]?.endedAt).toBeNull()
  })

  it('gives a script that threw a step of its own, unless a failed action says so', () => {
    const script = 'await tools.exec_command({ cmd: "ls" }); undefined.x;'
    const failed = out(3, 'c1', 'Script failed', 'Script error:\nTypeError')
    expect(read(exec(1, 'c1', script), item(2, ran('i1', 'ls')), failed).shown).toEqual(['✓ ls', '✗ the script failed'])
    const refused = { type: 'CommandExecution', id: 'i1', command: ['ls'], cwd: REPO, status: 'declined', exit_code: -1 }
    expect(read(exec(1, 'c1', script), item(2, refused), failed).shown).toEqual(['✗ ls'])
  })

  it('reads edits, tools, pictures and helpers', () => {
    const { shown, steps, entry } = read(
      exec(1, 'c1', 'await go();'),
      item(2, { type: 'FileChange', id: 'i1', status: 'completed', changes: {
        [`${REPO}/old.ts`]: { type: 'update', unified_diff: '@@ -1 +1 @@\n--- gone\n+++ here\n', move_path: `${REPO}/new.ts` },
        [`${REPO}/dead.ts`]: { type: 'delete', content: 'a\nb\n' },
      } }),
      item(3, { type: 'McpToolCall', id: 'i2', server: 'notes', tool: 'find', status: 'completed', result: { content: [], isError: true } }),
      item(4, { type: 'ImageView', id: 'i3', path: 'file:///home/dev/projects/example-app/a%20b.png' }),
      item(5, { type: 'SubAgentActivity', id: 'i4', kind: 'started', agent_thread_id: '00000000-0000-4000-8000-0000000000f4', agent_path: '/root/check_tests' }),
      item(6, { type: 'SubAgentActivity', id: 'i5', kind: 'completed', agent_thread_id: '00000000-0000-4000-8000-0000000000f4' }),
      item(7, { type: 'AgentMessage', id: 'i6', content: [] }),
      item(8, { ...ran('i7', 'whoami'), source: 'user_shell' }),
      out(9, 'c1', 'Script completed', ''),
    )
    expect(shown).toEqual(['✓ edit old.ts, new.ts, dead.ts', '✗ mcp__notes__find', '✓ view_image a b.png', '✓ start agent: check_tests'])
    expect(steps[0]).toMatchObject({ diffStats: { added: 1, removed: 3 } })
    expect(entry.filesTouched).toEqual([`${REPO}/a b.png`, `${REPO}/dead.ts`, `${REPO}/new.ts`, `${REPO}/old.ts`])
  })
})

describe('a direct call', () => {
  const direct = (id: string, name: string, args: object): Row => [1, 'response_item', { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }]
  const answer = (id: string, output: string): Row => [3, 'response_item', { type: 'function_call_output', call_id: id, output }]

  it('fails by the exit its output opens with, not by one printed below', () => {
    const shown = (output: string) => read(direct('d1', 'exec_command', { cmd: 'pnpm test' }), answer('d1', output)).shown
    expect(shown('Wall time: 1 seconds\nProcess exited with code 1\nOutput:\nFAIL')).toEqual(['✗ pnpm test'])
    expect(shown('Process running with session ID 7\nOutput:\nExit code: 1\n')).toEqual(['✓ pnpm test'])
  })

  it('takes its failure from a record that shares its id, and no second step', () => {
    const record = { type: 'FileChange', id: 'd1', changes: {}, status: 'failed' }
    const { steps } = read(direct('d1', 'apply_patch', { input: '*** Add File: a.ts\n+one' }), item(2, record), answer('d1', 'no'))
    expect(steps.map((s) => [s.callId, s.isError])).toEqual([['d1', true]])
  })
})

describe('scriptOf', () => {
  const args = (text: string) => scriptOf(`await tools.x(${text})`)?.calls.map((c) => [c.args, c.whole])

  it('reads literals and never a variable', () => {
    expect(args(String.raw`{ a: 'it\'s', "b": "\x41\u{1F600}\n", c: [1, -2.5, true, null], d: { e: ${'`x\ny`'} }, }`)).toEqual([
      [{ a: "it's", b: 'A😀\n', c: [1, -2.5, true, null], d: { e: 'x\ny' } }, true],
    ])
    expect(args('{ a: "x" + y, b: 1, c: f({ d: 2 }), e: `n${1}` }')).toEqual([[{ b: 1 }, false]])
    expect(args('{ a: 1, ...rest, b: 2 }')).toEqual([[{ b: 2 }, false]])
    expect(args('{ a: 1, a: b }')).toEqual([[{}, false]])
    expect(args('String.raw`a\\n`')).toEqual([[{ input: 'a\\n' }, true]])
    expect(args('patch')).toEqual([[{}, false]])
  })

  it('finds no call in a string, a comment, a pattern or a shell command', () => {
    expect(scriptOf('const a = "tools.x()"; /* tools.y() */ const b = /tools.z(1)/; // tools.w()')?.calls).toEqual([])
    expect(scriptOf('rg "tools.exec_command(" src')).toBeNull()
    expect(scriptOf("git commit -m 'let it be'")).toBeNull()
  })

  it('ends on text cut short or nested past reading', () => {
    const templates = `await tools.x({ a: ${'`${'.repeat(20_000)}`
    for (const text of ['await tools.x({ a: "', 'await tools.x({ a: [', 'await tools.x(', `await tools.x({ a: ${'['.repeat(20_000)}`, templates]) {
      expect(scriptOf(text)?.calls).toHaveLength(1)
    }
  })
})

describe('exitFailed', () => {
  it.each([
    ['ls', 0, false],
    ['pnpm test', 1, true],
    ['grep -r x src', 1, false],
    ['/usr/bin/rg x', 1, false],
    ['cd src && diff a b', 1, false],
    ['test -f a', 1, false],
    ['grep -r x missing', 2, true],
    ['grep x a && pnpm test', 1, true],
    ['git diff --exit-code', 1, true],
    ['pnpm test', -1, true],
  ])('%s, exit %i', (command, exit, failed) => {
    expect(exitFailed(command, exit)).toBe(failed)
  })
})

describe('record types these versions added', () => {
  it('are known', () => {
    const codex = JSON.stringify({ timestamp: '2026-12-04T10:00:00Z', type: 'event_msg', payload: { type: 'raw_response_completed', response_id: 'r1' } })
    expect(parseCodexLine(codex, 1).kind).toBe('record')
    expect(readCodexHead([codex], { session: ID }).tally.unknownTypes).toEqual(new Map())
    for (const type of ['api-request-route', 'call-started']) {
      const line = JSON.stringify({ type })
      expect(parseClaudeLine(line, 1).kind).toBe('record')
      expect(readClaudeHead([line], { kind: 'session', session: ID }).tally.unknownTypes, type).toEqual(new Map())
    }
  })
})

