/**
 * When a command's exit code is a failure: one rule for all three runners.
 *
 * Any exit but 0 is a failure, save one case. `grep`, `rg`, `find`, `diff`, `test` and `[` exit
 * 1 to answer "nothing found", "they differ" or "no", so 1 is no failure when one of them is the
 * last command run. Claude Code sets its own error flag this way and the app takes that flag as
 * it stands, so Codex and Antigravity commands, whose logs give only the number, follow it too.
 *
 * This decides only what a step shows. A delivery mark (`delivery/marks.ts`) needs an exit of 0.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import { shellCommandsOf } from './delivery/shell.js'

const ANSWERS_WITH_ONE: ReadonlySet<string> = new Set(['grep', 'rg', 'find', 'diff', 'test', '['])

export function exitFailed(command: string, exitCode: number): boolean {
  if (exitCode !== 1) return exitCode !== 0
  const last = shellCommandsOf(command).at(-1)?.words[0] ?? ''
  return !ANSWERS_WITH_ONE.has(last.split('/').at(-1) ?? last)
}
