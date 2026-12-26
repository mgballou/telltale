// The shell loop Rust runs inside a distro (`WSL_LOOP` in git.rs), run here by `sh` with
// real git. It may answer "no repository" only when git says so or the folder is gone.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

const GIT_RS = readFileSync(fileURLToPath(new URL('../src-tauri/src/host/git.rs', import.meta.url)), 'utf8')
const LOOP = /pub const WSL_LOOP: &str = r#"([\s\S]*?)"#;/.exec(GIT_RS)?.[1] ?? ''

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'runs-git-loop-'))
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** The loop's answer for each folder, in the order asked: `+<dir>`, `-` or `?`. */
function ask(cwds: readonly string[], path = process.env['PATH'] ?? ''): readonly string[] {
  const out = execFileSync('sh', ['-c', LOOP], { input: `${cwds.join('\n')}\n`, env: { ...process.env, PATH: path } })
  const answers = new Map(out.toString().split('\n').filter(Boolean).map((line) => line.split('\t') as [string, string]))
  return cwds.map((_, i) => answers.get(String(i)) ?? 'unanswered')
}

/** A `PATH` entry holding a `git` that runs `script`. */
function fakeGit(script: string): string {
  const bin = temp()
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return `${bin}${delimiter}${process.env['PATH'] ?? ''}`
}

describe.skipIf(process.platform === 'win32')('WSL_LOOP', () => {
  it('answers a repository with its common dir, and a plain or missing folder with none', () => {
    const root = temp()
    const repo = join(root, 'repo')
    execFileSync('git', ['init', '-q', repo])
    const plain = join(root, 'plain')
    mkdirSync(plain)
    writeFileSync(join(root, 'file'), '')
    expect(ask([repo, plain, join(root, 'gone'), join(root, 'file', 'under')])).toEqual([`+${repo}/.git`, '-', '-', '-'])
  })

  it('does not answer none for a folder whose repository git cannot read', () => {
    const root = temp()
    const broken = join(root, 'broken')
    mkdirSync(broken)
    writeFileSync(join(broken, '.git'), 'not a gitdir line\n')
    // Git passes over an empty .git folder and says there is no repository.
    const skipped = join(root, 'skipped')
    mkdirSync(join(skipped, '.git'), { recursive: true })
    mkdirSync(join(skipped, 'under'))
    const loop = join(root, 'loop')
    symlinkSync(loop, loop)
    expect(ask([broken, skipped, join(skipped, 'under'), loop])).toEqual(['?', '?', '?', '?'])
  })

  it('does not answer none when git fails for another reason', () => {
    const plain = temp()
    const refused = fakeGit('echo "fatal: detected dubious ownership in repository" >&2\nexit 128')
    expect(ask([plain], refused)).toEqual(['?'])
    expect(ask([plain], fakeGit('kill -TERM $$'))).toEqual(['?'])
  })

  it('does not answer none when git is not installed', () => {
    const bin = temp()
    for (const tool of ['sh', 'xargs']) {
      symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`]).toString().trim(), join(bin, tool))
    }
    expect(ask([temp(), join(bin, 'gone')], bin)).toEqual(['?', '?'])
  })
})
