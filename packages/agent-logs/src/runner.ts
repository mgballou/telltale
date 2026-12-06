/**
 * The three runners Runs reads. Every module names a runner with this
 * type, so there is one list to change.
 */
export const RUNNER_KINDS = ['claude_code', 'codex', 'agy'] as const
export type RunnerKind = (typeof RUNNER_KINDS)[number]
