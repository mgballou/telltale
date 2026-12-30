import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  absPath,
  duration,
  hours,
  idleThreshold,
  isTypedTurn,
  mins,
  modelFamilyOf,
  NO_USAGE,
  plusUsage,
  projectRootOf,
  shareCallTokens,
  toolCategoryOf,
  type RunnerKind,
  type TokenSums,
  type ToolCategory,
} from '../src/index.js'

const anyUsage = fc.record({
  inputTokens: fc.nat({ max: 10_000_000 }),
  outputTokens: fc.nat({ max: 10_000_000 }),
  cacheReadTokens: fc.nat({ max: 10_000_000 }),
  cacheWrite5mTokens: fc.nat({ max: 10_000_000 }),
  cacheWrite1hTokens: fc.nat({ max: 10_000_000 }),
})

describe('toolCategoryOf', () => {
  it.each<[RunnerKind, string, ToolCategory]>([
    // Claude Code
    ['claude_code', 'Read', 'Read'],
    ['claude_code', 'LS', 'Read'],
    ['claude_code', 'Glob', 'Read'],
    ['claude_code', 'Grep', 'Read'],
    ['claude_code', 'ViewImage', 'Read'],
    ['claude_code', 'Bash', 'Command'],
    ['claude_code', 'Edit', 'Edit'],
    ['claude_code', 'MultiEdit', 'Edit'],
    ['claude_code', 'Write', 'Edit'],
    ['claude_code', 'NotebookEdit', 'Edit'],
    ['claude_code', 'WebSearch', 'Web'],
    ['claude_code', 'WebFetch', 'Web'],
    ['claude_code', 'Agent', 'Agent'],
    ['claude_code', 'Task', 'Agent'],
    ['claude_code', 'mcp__github__list_issues', 'Other'],
    ['claude_code', 'run_command', 'Other'],

    // Codex
    ['codex', 'read_file', 'Read'],
    ['codex', 'list_dir', 'Read'],
    ['codex', 'grep_files', 'Read'],
    ['codex', 'view_image', 'Read'],
    ['codex', 'exec_command', 'Command'],
    ['codex', 'write_stdin', 'Command'],
    ['codex', 'shell', 'Command'],
    ['codex', 'exec', 'Command'],
    ['codex', 'apply_patch', 'Edit'],
    ['codex', 'write_file', 'Edit'],
    ['codex', 'edit_file', 'Edit'],
    ['codex', 'web_search_call', 'Web'],
    ['codex', 'web_search', 'Web'],
    ['codex', 'web_fetch', 'Web'],
    ['codex', 'web__run', 'Web'],
    ['codex', 'spawn_agent', 'Agent'],
    ['codex', 'mcp_tool_call', 'Other'],
    ['codex', 'wait', 'Other'],
    ['codex', 'Bash', 'Other'],

    // Antigravity (agy)
    ['agy', 'read_file', 'Read'],
    ['agy', 'run_command', 'Command'],
    ['agy', 'edit_file', 'Edit'],
    ['agy', 'write_file', 'Edit'],
    ['agy', 'search_web', 'Web'],
    ['agy', 'invoke_subagent', 'Agent'],
    ['agy', 'manage_task', 'Other'],
    ['agy', 'send_message', 'Other'],
    ['agy', 'schedule', 'Other'],
    ['agy', 'generate_image', 'Other'],
    ['agy', 'unknown_custom_tool', 'Other'],
  ])('maps %s %s to %s', (runner, rawToolName, expected) => {
    expect(toolCategoryOf(runner, rawToolName)).toBe(expected)
  })
})

describe('isTypedTurn', () => {
  it('accepts a real Claude user prompt and rejects harness wrappers and non-human rows', () => {
    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        message: { role: 'user', content: 'Fix the flaky test in rollups.' },
      }),
    ).toBe(true)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: [{ type: 'text', text: 'Check pricing.' }] },
      }),
    ).toBe(true)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' }],
        },
      }),
    ).toBe(false)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        isSidechain: true,
        message: { role: 'user', content: 'Subagent task prompt' },
      }),
    ).toBe(false)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: 'Meta prompt' },
      }),
    ).toBe(false)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: 'Compact summary' },
      }),
    ).toBe(false)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        origin: { kind: 'task-notification' },
        promptSource: 'system',
        message: { role: 'user', content: 'Done' },
      }),
    ).toBe(false)

    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        promptSource: 'system',
        message: { role: 'user', content: 'System generated' },
      }),
    ).toBe(false)

    expect(
      isTypedTurn('claude_code', {
        type: 'assistant',
        message: { role: 'assistant', content: 'Working on it.' },
      }),
    ).toBe(false)
  })

  it.each([
    '<task-notification>task finished</task-notification>',
    '<system-reminder>remember this</system-reminder>',
    '<command-name>/compact</command-name>',
    '<command-message>compact</command-message>',
    '<local-command-stdout>ok</local-command-stdout>',
    '<bash-stdout>hello</bash-stdout>',
    '<user-prompt-submit-hook>hook</user-prompt-submit-hook>',
    'This session is being continued from a previous conversation.',
    'Base directory for this skill: /home/dev/.claude/skills/review',
    'Caveat: The messages below were generated by the user.',
    '[Request interrupted by user]',
  ])('rejects Claude NOT_TYPED wrapper in the first 400 chars: %s', (wrapper) => {
    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        message: { role: 'user', content: `  ${wrapper} trailing text` },
      }),
    ).toBe(false)
  })

  it('still accepts a Claude prompt when a wrapper string only appears after char 400', () => {
    const longPrefix = 'Please review this long specification carefully. '.repeat(12)
    expect(
      isTypedTurn('claude_code', {
        type: 'user',
        message: { role: 'user', content: `${longPrefix}\nCaveat: quoted example.` },
      }),
    ).toBe(true)
  })

  it('filters Codex turns using CODEX_INJECTED prefixes', () => {
    expect(
      isTypedTurn('codex', {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Run the unit tests.' }],
        },
      }),
    ).toBe(true)

    expect(
      isTypedTurn('codex', {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Running.' }],
        },
      }),
    ).toBe(false)

    for (const prefix of [
      '<environment_context>\n<cwd>/home/dev</cwd>',
      '# AGENTS.md instructions for /home/dev',
      '<user_instructions>follow style</user_instructions>',
      '<permissions>read-only</permissions>',
      '<recommended_plugins>none</recommended_plugins>',
      '# Context from my IDE setup',
    ]) {
      expect(
        isTypedTurn('codex', {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `   ${prefix}` }],
          },
        }),
      ).toBe(false)
    }
  })

  it('accepts only non-empty USER_INPUT with source USER_EXPLICIT for agy', () => {
    expect(
      isTypedTurn('agy', {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: 'Build the parser.',
      }),
    ).toBe(true)

    expect(
      isTypedTurn('agy', {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '   \n  ',
      }),
    ).toBe(false)

    expect(
      isTypedTurn('agy', {
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content: 'Notice',
      }),
    ).toBe(false)

    expect(
      isTypedTurn('agy', {
        type: 'USER_INPUT',
        source: 'SYSTEM',
        content: 'Injected',
      }),
    ).toBe(false)
  })

  it('returns false on non-record inputs', () => {
    expect(isTypedTurn('claude_code', null)).toBe(false)
    expect(isTypedTurn('codex', 'user')).toBe(false)
    expect(isTypedTurn('agy', [1, 2, 3])).toBe(false)
  })
})

describe('shareCallTokens', () => {
  it('returns empty array when toolCalls is 0 and refuses invalid counts', () => {
    expect(shareCallTokens(NO_USAGE, 0)).toEqual([])
    expect(() => shareCallTokens(NO_USAGE, -1)).toThrow()
    expect(() => shareCallTokens(NO_USAGE, 1.5)).toThrow()
    expect(() => shareCallTokens(NO_USAGE, Number.NaN)).toThrow()
  })

  it('distributes remainders deterministically to earlier steps', () => {
    const usage: TokenSums = {
      inputTokens: 10,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheWrite5mTokens: 1,
      cacheWrite1hTokens: 0,
    }
    expect(shareCallTokens(usage, 3)).toEqual([
      {
        inputTokens: 4,
        outputTokens: 3,
        cacheReadTokens: 1,
        cacheWrite5mTokens: 1,
        cacheWrite1hTokens: 0,
      },
      {
        inputTokens: 3,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
      },
      {
        inputTokens: 3,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
      },
    ])
  })

  it('splits unknown-retention cache writes across tool steps', () => {
    expect(shareCallTokens({ ...NO_USAGE, cacheWriteUnknownTokens: 56 }, 2)).toEqual([
      { ...NO_USAGE, cacheWriteUnknownTokens: 28 },
      { ...NO_USAGE, cacheWriteUnknownTokens: 28 },
    ])
  })

  it('conserves every token column across k >= 1 tool calls', () => {
    fc.assert(
      fc.property(anyUsage, fc.integer({ min: 1, max: 64 }), (usage, toolCalls) => {
        const shares = shareCallTokens(usage, toolCalls)
        expect(shares).toHaveLength(toolCalls)

        const summed = shares.reduce(plusUsage, NO_USAGE)
        expect(summed).toEqual(usage)

        for (const key of [
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWrite5mTokens',
          'cacheWrite1hTokens',
        ] as const) {
          const vals = shares.map((s) => s[key])
          expect(Math.max(...vals) - Math.min(...vals)).toBeLessThanOrEqual(1)
        }
      }),
    )
  })
})

describe('idleThreshold', () => {
  it('clamps below 4h at 10 min, above 48h at 90 min, and interpolates linearly between', () => {
    expect(idleThreshold(hours(1))).toBe(mins(10))
    expect(idleThreshold(hours(4))).toBe(mins(10))
    expect(idleThreshold(hours(26))).toBe(mins(50))
    expect(idleThreshold(hours(48))).toBe(mins(90))
    expect(idleThreshold(hours(72))).toBe(mins(90))
  })

  it('is monotonic and bounded within [10 min, 90 min]', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: hours(100) }),
        fc.integer({ min: 0, max: hours(100) }),
        (a, b) => {
          const lo = duration(Math.min(a, b))
          const hi = duration(Math.max(a, b))
          const gLo = idleThreshold(lo)
          const gHi = idleThreshold(hi)
          expect(gLo).toBeGreaterThanOrEqual(mins(10))
          expect(gHi).toBeLessThanOrEqual(mins(90))
          expect(gLo).toBeLessThanOrEqual(gHi)
        },
      ),
    )
  })
})

describe('modelFamilyOf', () => {
  it('strips trailing date suffixes and Gemini effort suffixes', () => {
    expect(modelFamilyOf('claude-opus-5-5-20261001')).toBe('claude-opus-5-5')
    expect(modelFamilyOf('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
    expect(modelFamilyOf('gemini-3.8-flash-high')).toBe('gemini-3.8-flash')
    expect(modelFamilyOf('gemini-4-neon-xhigh')).toBe('gemini-4-neon')
    expect(modelFamilyOf('gemini-4-hydrogen-tiered-high')).toBe('gemini-4-hydrogen-tiered')
    expect(modelFamilyOf('gpt-6-luna')).toBe('gpt-6-luna')
  })
})

describe('projectRootOf', () => {
  it('uses gitCommonDir when present and ending in .git', () => {
    expect(
      projectRootOf(
        absPath('/home/dev/projects/.worktrees/example-app-feature/src'),
        absPath('/home/dev/projects/example-app/.git'),
      ),
    ).toBe('/home/dev/projects/example-app')

    expect(
      projectRootOf(
        absPath('C:\\dev\\projects\\.worktrees\\example-app-feature'),
        absPath('C:\\dev\\projects\\example-app\\.git'),
      ),
    ).toBe('C:\\dev\\projects\\example-app')

    expect(
      projectRootOf(
        absPath('\\\\wsl.localhost\\Distro\\home\\dev\\projects\\.worktrees\\example-app-feat'),
        absPath('\\\\wsl.localhost\\Distro\\home\\dev\\projects\\example-app\\.git'),
      ),
    ).toBe('\\\\wsl.localhost\\Distro\\home\\dev\\projects\\example-app')
  })

  it('folds .../.worktrees/<repo>-<area>/... to <root>/<repo> when git gives no answer', () => {
    expect(
      projectRootOf(absPath('/home/dev/projects/.worktrees/billing-feat/packages/core'), null),
    ).toBe('/home/dev/projects/billing')

    expect(projectRootOf(absPath('/home/dev/projects/.worktrees/billing-feat'), null)).toBe(
      '/home/dev/projects/billing',
    )

    expect(
      projectRootOf(absPath('C:\\dev\\projects\\.worktrees\\billing-feat\\src'), null),
    ).toBe('C:\\dev\\projects\\billing')

    expect(
      projectRootOf(
        absPath('\\\\wsl.localhost\\Distro\\home\\dev\\projects\\.worktrees\\billing-feat'),
        null,
      ),
    ).toBe('\\\\wsl.localhost\\Distro\\home\\dev\\projects\\billing')

    expect(
      projectRootOf(
        absPath('/home/dev/projects/.worktrees/billing-feat'),
        absPath('/home/dev/bare/billing.git'),
      ),
    ).toBe('/home/dev/projects/billing')
  })

  it('keeps non-worktree paths and hyphenless worktree folder names unchanged', () => {
    expect(projectRootOf(absPath('/home/dev/projects/example-app'), null)).toBe(
      '/home/dev/projects/example-app',
    )
    expect(projectRootOf(absPath('/home/dev/projects/.worktrees/standalone'), null)).toBe(
      '/home/dev/projects/.worktrees/standalone',
    )
  })
})
