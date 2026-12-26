/** What a run's commands say about delivery. Every repository, commit and command is made up. */

import { describe, expect, it } from 'vitest'

import type { DeliveryMark } from '../src/delivery/marks.js'
import { commitId, DeliveryTrace, MARKS_CAP, pullRequestAddress, sameCommit } from '../src/delivery/marks.js'
import { shellCommandsOf } from '../src/delivery/shell.js'
import { instant } from '../src/primitives.js'
import type { RunnerKind } from '../src/runner.js'

const PR = 'https://github.com/acme/tools/pull/7'
const OTHER = 'https://github.com/acme/tools/pull/8'

type Call = readonly [command: string, output?: string | null, more?: { readonly error?: boolean; readonly session?: string; readonly folder?: string }]

/** The marks of these commands, run one after another, without their times. */
function marks(calls: readonly Call[], runner: RunnerKind = 'claude_code'): readonly object[] {
  const trace = new DeliveryTrace(runner)
  for (const [i, [command, output, more]] of calls.entries()) {
    const id = `call-${String(i)}`
    trace.call(more?.session ?? 'root', id, command, instant(i * 10), more?.folder ?? null)
    if (output !== undefined) trace.result(id, more?.error === true, output, instant(i * 10 + 5))
  }
  return trace.delivery().marks.map((mark: DeliveryMark) => Object.fromEntries(Object.entries(mark).filter(([key]) => key !== 'at')))
}

const COMMIT = ['git commit -m "Add a retry"', '[retry 1a2b3c4] Add a retry\n 1 file changed'] as const
const OPEN = ['gh pr create --title "Retry" --body "Adds one"', `${PR}\n`] as const

describe('shell commands', () => {
  const words = (line: string): readonly (readonly string[])[] => shellCommandsOf(line).map((c) => c.words)

  it('keeps quoted text, heredocs, substitutions and comments out of the commands', () => {
    expect(words('echo "a && gh pr merge 1" \'; gh x\' # gh pr merge 2')).toEqual([['echo', 'a && gh pr merge 1', '; gh x']])
    expect(words('gh pr create --body "$(cat <<\'EOF\'\nSay "hi" && gh pr merge 3)\nEOF\n)" && git status')).toEqual([['gh', 'pr', 'create', '--body', '$'], ['git', 'status']])
    expect(words('cat > notes <<EOF\ngh pr merge 4\nEOF\ngit status')).toEqual([['cat', '>', 'notes'], ['git', 'status']])
    expect(words('git push 2>&1 | tail -5')).toEqual([['git', 'push', '2>&1'], ['tail', '-5']])
  })

  it('reads the line inside a shell call, quoted or as a bare argument list', () => {
    expect(words("bash -lc 'git add . && git commit'")).toEqual([['git', 'add', '.'], ['git', 'commit']])
    expect(words('/bin/bash -lc git add . && git commit')).toEqual([['git', 'add', '.'], ['git', 'commit']])
    expect(words('GH_HOST=x timeout 60 gh pr view')).toEqual([['gh', 'pr', 'view']])
  })

  it.each([
    ['x', [true]],
    ['x && y', [true, true]],
    ['x; y', [false, true]],
    ['x | y', [false, true]],
    ['x || y', [false, false]],
    ['x || y; z', [false, false, true]],
    ['x &', [false]],
    ['x;', [true]],
  ])('says which commands a zero exit proves: %s', (line, proven) => {
    expect(shellCommandsOf(line).map((c) => c.provenByExit)).toEqual(proven)
  })
})

describe('addresses and commits', () => {
  it('spells one pull request one way, and refuses anything else', () => {
    expect(pullRequestAddress('https://GitHub.com/Acme/tools/pull/007/files#diff')).toBe(PR)
    for (const text of ['acme/tools#7', 'https://github.com/acme/tools/issues/7', 'https://github.com/acme/tools/pull/', 'retry']) expect(pullRequestAddress(text)).toBeNull()
  })

  it('takes a commit of 7 to 40 hex digits, short or whole', () => {
    expect(commitId(' 1A2B3C4 ')).toBe('1a2b3c4')
    expect([commitId('1a2b3c'), commitId('retry-1')]).toEqual([null, null])
    expect(sameCommit('1a2b3c4', '1a2b3c4d5e6f')).toBe(true)
    expect(sameCommit('1a2b3c4d', '1a2b3c4e')).toBe(false)
  })
})

describe('delivery marks', () => {
  it('ties a pull request to the commit the same folder made last', () => {
    expect(marks([COMMIT, OPEN])).toEqual([
      { kind: 'committed', commit: '1a2b3c4' },
      { kind: 'opened', pullRequest: PR, commit: '1a2b3c4' },
    ])
  })

  it.each<[string, readonly Call[]]>([
    ['a checkout came between', [COMMIT, ['git checkout other', ''], OPEN]],
    ['a later commit printed no id', [COMMIT, ['git commit -qm more', ''], OPEN]],
    ['it opens another branch', [COMMIT, ['gh pr create --head other --fill', PR]]],
    ['the shell moved to another folder', [COMMIT, ['cd /work/other && ls', ''], OPEN]],
    ['the commit was in another folder', [['git -C /work/other commit -m x', '[x 1a2b3c4] x'], OPEN]],
    ['another session made it', [[COMMIT[0], COMMIT[1], { session: 'agent-1' }], OPEN]],
    ['the runner started it elsewhere', [[COMMIT[0], COMMIT[1], { folder: '/work/a' }], [OPEN[0], OPEN[1], { folder: '/work/b' }]]],
  ])('does not tie them when %s', (_, calls) => {
    expect(marks(calls).at(-1)).toEqual({ kind: 'opened', pullRequest: PR, commit: null })
  })

  it('opens nothing on a refusal that prints the address of the one already open', () => {
    expect(marks([['git push && gh pr create --fill', `a pull request for branch "retry" already exists:\n${PR}`, { error: true }]])).toEqual([])
  })

  it('reads a push without inferring its pull request from a checkout', () => {
    const push: Call = ['git push 2>&1', 'To github.com:acme/tools.git\n   1a2b3c4..5d6e7f8  retry -> retry\n']
    expect(marks([push])).toEqual([{ kind: 'pushed', from: '1a2b3c4', to: '5d6e7f8', pullRequest: null }])
    expect(marks([[`gh pr checkout ${PR}`, ''], push]).at(-1)).toMatchObject({ kind: 'pushed', pullRequest: null })
    expect(marks([OPEN, push]).at(-1)).toMatchObject({ kind: 'pushed', pullRequest: null })
    expect(marks([[`gh pr checkout ${PR}`, ''], ['git switch other', ''], push]).at(-1)).toMatchObject({ kind: 'pushed', pullRequest: null })
  })

  it.each([
    `echo $'don\\'t; gh pr review ${PR} --approve'`,
    `echo "$(printf %s $'don\\'t); gh pr review ${PR} --approve')"`,
    `echo $(printf %s $'don\\'t); gh pr review ${PR} --approve')`,
  ])('keeps ANSI-C quoted text out of delivery marks: %s', (command) => {
    expect(marks([[command, '']])).toEqual([])
  })

  it.each(['--dry-run', '--dr', '-n', '-vn', '$mode', "$'--dry-run'"])('ignores proposed updates from git push %s', (flag) => {
    expect(marks([[`git push ${flag} origin retry`, '   1a2b3c4..5d6e7f8  retry -> retry']])).toEqual([])
  })

  it.each([
    'git push --dry-run>/dev/null',
    'git push -n>/dev/null',
    'git push --dry-run>>push.log',
    'git push --dry-run>&2',
    'git push --dry-run&>/dev/stdout',
    "bash -c 'git push --dry-run>/dev/null'",
  ])('sees the dry-run flag before an attached redirection: %s', (command) => {
    expect(marks([[command, '   1a2b3c4..5d6e7f8  retry -> retry']])).toEqual([])
  })

  it.each([
    ['git push origin>/dev/null', ['git', 'push', 'origin', '>/dev/null']],
    ['git push&>>push.log', ['git', 'push', '&>>push.log']],
    ['git push 2>&1', ['git', 'push', '2>&1']],
    ['git push 2>>push.log', ['git', 'push', '2>>push.log']],
    ['git commit -m "a>b" c\\>d', ['git', 'commit', '-m', 'a>b', 'c>d']],
  ])('keeps a redirection apart from the word before it: %s', (command, words) => {
    expect(shellCommandsOf(command).map((c) => c.words)).toEqual([words])
  })

  it('does not reuse dry-run output for another push in the same call', () => {
    expect(marks([['git push --dry-run origin retry && git push origin docs', '   1a2b3c4..5d6e7f8  retry -> retry']])).toEqual([])
  })

  it.each([
    'git pull && git push',
    'git push; git fetch',
    'git fetch & git push',
    'git fetch || git push',
    'git push 2>&1 | tail -3',
    'git push 2> >(git fetch)',
    'MODE=$(git fetch >&2) git push',
    'git push --dry-ru?',
    'git push --dry-{run,run}',
    'git push <<EOF\n$(git fetch >&2)\nEOF',
  ])('does not attribute shared output to a push: %s', (command) => {
    expect(marks([[command, '   1a2b3c4..5d6e7f8  retry -> retry']])).toEqual([])
  })

  it.each(['git push # update', "bash -lc 'git push'", '/bin/bash -lc git push', 'timeout 60 git -C repo push'])(
    'reads a range from an isolated push: %s',
    (command) => {
      expect(marks([[command, '   1a2b3c4..5d6e7f8  retry -> retry']]))
        .toEqual([{ kind: 'pushed', from: '1a2b3c4', to: '5d6e7f8', pullRequest: null }])
    },
  )

  it('drops the old end of a push to main, which any goal may have landed', () => {
    expect(marks([['git push', '   1a2b3c4..5d6e7f8  HEAD -> main']])).toEqual([{ kind: 'pushed', from: null, to: '5d6e7f8', pullRequest: null }])
  })

  it.each([
    [`gh pr review ${PR} --request-changes --body "--approve"`, 'changes-requested'],
    ['gh pr review 7 -R acme/tools -a', 'approved'],
    [`gh pr review ${PR} -c -b "Looks fine"`, 'commented'],
  ])('reads the answer of a review: %s', (command, answer) => {
    expect(marks([[command, '']])).toEqual([{ kind: 'reviewed', pullRequest: PR, answer, confirmed: true }])
  })

  it('does not guess the repository of a bare number', () => {
    expect(marks([['gh pr review 7 --approve', '']])).toEqual([])
    expect(marks([OPEN, ['gh pr review 8 --approve', '']])).toHaveLength(1)
  })

  it('leaves a review or a merge unconfirmed when the log does not show its exit', () => {
    const review = `gh pr review ${PR} --approve`
    const answered = (confirmed: boolean): object[] => [{ kind: 'reviewed', pullRequest: PR, answer: 'approved', confirmed }]
    expect(marks([[`${review} | cat`, '']])).toEqual(answered(false))
    expect(marks([[review, 'Command running in background with ID: b1']])).toEqual(answered(false))
    expect(marks([[review]])).toEqual(answered(false))
    expect(marks([[review, '', { error: true }]])).toEqual([])
    expect(marks([[review, '']], 'codex')).toEqual(answered(false))
    expect(marks([[review, 'Exit code: 0\nOutput:\n']], 'codex')).toEqual(answered(true))
    expect(marks([[review, '{"output":"","metadata":{"exit_code":0}}']], 'codex')).toEqual(answered(true))
    expect(marks([[review, 'Process exited with code 1\n']], 'codex')).toEqual([])
  })

  it.each([
    '--squash 2>&1', '--squash >/dev/null', '--squash > /dev/null', '--squash 2>> merge.log', '--squash &> merge.log', '--squash >& merge.log',
    '--squash < /dev/null', '--squash >/dev/null 2>&1', '--squash>/dev/null', '--squash> merge.log', '--squash&>merge.log',
    '--squash</dev/null', '--squash 0</dev/null', '--squash <&-', '--squash<<<y', '--squash <<< y', '--squash<<END\ny\nEND\n', '-m > merge.log', '-m >merge.log', '-m </dev/null', '-d -m',
  ])('does not read a redirection as the name of the pull request: %s', (args) => {
    const merged = { kind: 'merged', pullRequest: PR, confirmed: true }
    expect(marks([OPEN, [`gh pr merge ${args}`, '']]).at(-1)).toEqual(merged)
    // A heredoc's body ends the line, so there the name can only stand first.
    if (!args.includes('\n')) expect(marks([[`gh pr merge ${args} ${PR}`, '']])).toEqual([merged])
    expect(marks([[`gh pr merge ${PR} ${args}`, '']])).toEqual([merged])
  })

  it.each(['</dev/null', '<&-', '<<<y', '<<END\ny\nEND', '>merge.log', '&>merge.log'])('ends the address at a redirection with no space before it: %s', (redirection) => {
    expect(marks([[`gh pr merge ${PR}${redirection}`, '']])).toEqual([{ kind: 'merged', pullRequest: PR, confirmed: true }])
    expect(marks([[`gh pr review --approve ${PR}${redirection}`, '']])).toEqual([{ kind: 'reviewed', pullRequest: PR, answer: 'approved', confirmed: true }])
  })

  it('keeps the lines after a here-string', () => {
    expect(marks([[`cat <<<y\ngh pr merge ${PR}`, '']])).toEqual([{ kind: 'merged', pullRequest: PR, confirmed: true }])
    expect(marks([[`echo $(cat <<< y\n) && gh pr merge ${PR}`, '']])).toEqual([{ kind: 'merged', pullRequest: PR, confirmed: true }])
  })

  it.each([
    'echo $((1<<2))',
    'echo "$((1<<2))"',
    'echo $(( (1<<2) + 1 ))',
    'echo $((1<<$((1<<1))))',
    'echo $(echo $((1<<2))\necho done)',
    'n=$((1<<bits))',
    'n=$((1 <<\nbits))',
    '((n=1<<2))',
    'a[1<<2]=3',
    'a[b[1<<2]]+=3',
    'a[1<<2]=3 b[1<<2]=4',
    '((n<<=2))',
    'for ((i=1;i<1<<4;i<<=1)); do echo $i; done',
    'echo $[1<<2]',
    'echo ${name:1<<2}',
    'echo ${name:$((1<<2))}',
    'echo $(echo ${name:1<<2})',
  ])('keeps the lines after a shift, which opens no heredoc: %s', (command) => {
    expect(marks([[`${command}\ngh pr merge ${PR}`, '']])).toEqual([{ kind: 'merged', pullRequest: PR, confirmed: true }])
  })

  it.each([
    `echo $((cat <<EOF\ngh pr merge ${PR}\nEOF\n) )`,
    `((cat <<EOF\ngh pr merge ${PR}\nEOF\n) )`,
    `echo $((1<<2)) <<EOF\ngh pr merge ${PR}\nEOF`,
    `echo $((1<<2)); cat <<EOF\n$((1<<2))\ngh pr merge ${PR}\nEOF`,
    `echo $((1 + ")); gh pr merge ${PR}"))`,
  ])('still keeps a heredoc body and quoted text beside a shift out of the commands: %s', (command) => {
    expect(marks([[command, '']])).toEqual([])
  })

  it('does not treat a quoted command name before a heredoc as an array assignment', () => {
    const script = '"a"[1<<EOF\n]=3\ngh pr merge ' + PR + '\nEOF'
    expect(marks([[script, '']])).toEqual([])
  })

  it('reads two groups that open together as commands, and an arithmetic command as one', () => {
    const merged = (confirmed: boolean): object[] => [{ kind: 'merged', pullRequest: PR, confirmed }]
    expect(marks([[`((cd app; ls); gh pr merge ${PR})`, '']])).toEqual(merged(true))
    expect(marks([[`((1<<2)) && gh pr merge ${PR}`, '']])).toEqual(merged(true))
    // Here a zero exit does not show that the merge ran.
    expect(marks([[`((1<<2)) || gh pr merge ${PR}`, '']])).toEqual(merged(false))
  })

  it('reads many unclosed openers in good time', () => {
    for (const opener of ['$((', '((', '${', '$[', '$((${']) expect(marks([[`git status\n${opener.repeat(2000)}`, '']])).toEqual([])
  }, 5000)

  it('reads -m as the merge method of a merge, and as a milestone elsewhere', () => {
    expect(marks([OPEN, ['gh pr merge -m 8', '']])).toHaveLength(1)
    expect(marks([[`gh pr merge -m ${PR}`, '']])).toEqual([{ kind: 'merged', pullRequest: PR, confirmed: true }])
    expect(marks([[`gh pr edit -m v2 ${PR}`, '']])).toEqual([{ kind: 'looked', pullRequest: PR, commit: null }])
  })

  it('keeps a body that starts like a redirection as the value of its flag', () => {
    for (const body of ['> quoted', '>']) {
      expect(marks([OPEN, [`gh pr review --approve --body "${body}" ${OTHER}`, '']]).at(-1)).toMatchObject({ kind: 'reviewed', pullRequest: OTHER })
    }
  })

  it('does not take auto-merge for a merge', () => {
    expect(marks([[`gh pr merge ${PR} --auto --squash`, '']])).toEqual([])
    expect(marks([[`gh pr merge ${PR} --squash`, '']])).toEqual([{ kind: 'merged', pullRequest: PR, confirmed: true }])
  })

  it('keeps a look once', () => {
    expect(marks([[`gh pr view ${OTHER}`, ''], [`gh pr diff ${OTHER}`, ''], ['git checkout 5d6e7f8', '']])).toEqual([
      { kind: 'looked', pullRequest: OTHER, commit: null },
      { kind: 'looked', pullRequest: null, commit: '5d6e7f8' },
    ])
  })

  it('says when a run had more marks than it keeps', () => {
    const trace = new DeliveryTrace('claude_code')
    for (let i = 0; i <= MARKS_CAP; i += 1) {
      trace.call('root', String(i), 'git commit -m x', instant(i))
      trace.result(String(i), false, `[x ${(0x1000000 + i).toString(16)}] x`, instant(i))
    }
    expect(trace.delivery()).toMatchObject({ cut: true })
    expect(trace.delivery().marks).toHaveLength(MARKS_CAP)
  })
})
