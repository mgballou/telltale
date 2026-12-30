/**
 * The only names a shared run may hold: tools and models that are public words.
 *
 * A log can hold any string where a tool or a model name goes. An MCP tool carries its
 * server's name, and a local model carries whatever its owner called it. So a name goes out
 * only if it is on a list or fits a pattern whose every word is listed here.
 */

/** What an MCP tool's name becomes. */
export const MCP_TOOL = 'MCP tool'
/** What a tool name off the list becomes. */
export const OTHER_TOOL = 'Other tool'
/** What a model name outside the patterns becomes. */
export const OTHER_MODEL = 'Other model'

/** Built-in tools of Claude Code, Codex and Antigravity, under the names their logs use. */
export const KNOWN_TOOLS = [
  // Claude Code
  'Agent', 'AskUserQuestion', 'Bash', 'BashOutput', 'Edit', 'ExitPlanMode', 'Glob', 'Grep', 'KillShell',
  'LS', 'MultiEdit', 'NotebookEdit', 'Read', 'Skill', 'Task', 'TodoWrite', 'ToolSearch', 'ViewImage',
  'WebFetch', 'WebSearch', 'Write',
  // Codex
  'apply_patch', 'edit_file', 'exec', 'exec_command', 'grep_files', 'list_dir', 'read_file', 'shell',
  'spawn_agent', 'update_plan', 'view_image', 'web_fetch', 'web_search', 'web_search_call', 'write_file',
  'write_stdin',
  // Antigravity, beside the names it shares with Codex
  'invoke_subagent', 'run_command', 'search_web',
] as const

/** Every tool name the format allows. */
export const SHARED_TOOLS = [...KNOWN_TOOLS, MCP_TOOL, OTHER_TOOL] as const
export type SharedTool = (typeof SHARED_TOOLS)[number]

const TOOLS: ReadonlyMap<string, SharedTool> = new Map(KNOWN_TOOLS.map((name) => [name, name]))

/** The name a tool goes out under. */
export function sharedToolOf(rawToolName: string): SharedTool {
  const known = TOOLS.get(rawToolName)
  if (known !== undefined) return known
  return rawToolName.startsWith('mcp__') ? MCP_TOOL : OTHER_TOOL
}

/**
 * Model names, each word of them listed. Digits are held to version numbers, because a
 * looser pattern (`gpt-` and then anything) would let a private name through.
 */
const MODEL_PATTERNS: readonly RegExp[] = [
  /^claude-(?:fable|mythos|opus|sonnet|haiku)-\d{1,2}(?:-\d{1,2})?$/,
  /^claude-\d(?:-\d)?-(?:opus|sonnet|haiku)$/,
  /^gpt-\d{1,2}(?:\.\d{1,2})?(?:-(?:astra|codex|luna|max|mini|nano|pro|sol|terra))?$/,
  /^gemini-\d{1,2}(?:\.\d{1,2})?-(?:argon|carbon|flash|flash-lite|hydrogen|neon|pro)(?:-(?:minimal|low|medium|high|xhigh))?$/,
]

/** Longer than any name the patterns allow. */
const MAX_MODEL_NAME = 40

/** True for a name the format allows as a model. */
export const isSharedModel = (name: string): boolean =>
  name === OTHER_MODEL || (name.length <= MAX_MODEL_NAME && MODEL_PATTERNS.some((re) => re.test(name)))

/** The name a model goes out under. A release date on the end is dropped. */
export function sharedModelOf(model: string): string {
  const undated = model.replace(/-\d{8}$/, '')
  return isSharedModel(undated) ? undated : OTHER_MODEL
}
