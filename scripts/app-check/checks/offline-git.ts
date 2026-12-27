// Run against a built Windows app: node scripts/app-check.mjs offline-git
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineCheck, type CheckContext } from '../check-api.ts'
import { marksFrom, sleep } from '../../app-check-m1/scan.ts'

const uid = '00000000-0000-4000-8000-000000000101'
const share = String.raw`\\telltale-nonexistent.invalid\fixtures\orchard\plum`
const logRoot = (profile: string): string => join(profile, 'fictional-logs')
const backing = (profile: string): string => join(profile, 'backing')
const repo = (profile: string): string => join(backing(profile), 'orchard', 'plum')
const fixture = join(import.meta.dirname, '../../../packages/agent-logs/fixtures/runs/claude/-home-dev-projects-example-app', uid + '.jsonl')

function command(exe: string, args: string[]): string {
  const result = spawnSync(exe, args, { encoding: 'utf8', timeout: 15000, windowsHide: true })
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr ?? 'command failed')
  return result.stdout.trim()
}

function log(profile: string, name: string, cwd: string, session: string): void {
  const rewriteLocation = (line: string): string => {
    const row = JSON.parse(line) as { cwd?: string; sessionId?: string }
    if (row.cwd !== undefined) row.cwd = cwd
    if (row.sessionId !== undefined) row.sessionId = session
    return JSON.stringify(row)
  }
  const lines = readFileSync(fixture, 'utf8').trim().split('\n')
  const folder = join(logRoot(profile), name)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, session + '.jsonl'), lines.map(rewriteLocation).join('\n') + '\n')
}

async function scan(ctx: CheckContext, mode: 'incremental' | 'full'): Promise<void> {
  const event = 'runs:reader-event'
  const from = (await marksFrom(ctx, event, 0)).length
  await ctx.page.getByTestId(mode === 'full' ? 'rescan-full' : 'rescan').click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  while (Date.now() < deadline) {
    const marks = await marksFrom(ctx, event, from)
    const started = marks.find(({ detail }) => detail['kind'] === 'scan-started' && detail['mode'] === mode)
    const finished = started && marks.find(({ detail }) => detail['kind'] === 'scan-finished' && detail['scanId'] === started.detail['scanId'])
    if (finished) {
      if (finished.detail['outcome'] !== 'done') throw new Error('Scan did not succeed')
      return
    }
    await sleep(200)
  }
  throw new Error('Scan did not finish')
}

interface Grouping {
  readonly cwd: string
  readonly project: string | undefined
  readonly saved: boolean
}

function result(ctx: CheckContext, label: string): Grouping[] {
  const snapshot = JSON.parse(readFileSync(join(ctx.profile, 'data', 'scan-index.json'), 'utf8')) as {
    projects: { id: string; repoRoot: string; worktreePaths: string[] }[]
    entries: { rootCwd: string; projectId: string }[]
  }
  return snapshot.entries.map((row) => {
    const project = snapshot.projects.find(({ id }) => id === row.projectId)
    const grouping = { cwd: row.rootCwd, project: project?.repoRoot, saved: project?.worktreePaths.includes(row.rootCwd) ?? false }
    ctx.info(label, JSON.stringify(grouping).replaceAll(ctx.profile.replaceAll('\\', '\\\\'), '<scratch>'))
    return grouping
  })
}

export default defineCheck({
  description: 'Scan fictional logs with a substituted drive and an unavailable share.',
  prepare(profile) {
    mkdirSync(logRoot(profile), { recursive: true })
    mkdirSync(join(repo(profile), 'fig'), { recursive: true })
    command('git.exe', ['-C', repo(profile), 'init', '--quiet'])
    mkdirSync(join(profile, 'config'), { recursive: true })
    const source = { id: 'src-fictional-outage', rootPath: logRoot(profile), runner: 'claude_code', label: 'Fictional outage', host: { kind: 'windows' }, addedAt: Date.now(), lastScannedAt: null }
    writeFileSync(join(profile, 'config', 'sources.json'), JSON.stringify({ format: 1, sources: [source] }))
  },
  async run(ctx) {
    await ctx.page.getByTestId('app-name').waitFor()
    await ctx.page.evaluate("window.location.hash = '#/readouts'")
    await ctx.page.getByTestId('rescan-full').waitFor()
    const occupied = command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-PSDrive -PSProvider FileSystem).Name -join ""']).toUpperCase()
    const mappings = command('subst.exe', [])
    const letter = [...'ZYXWVUTSRQPONMLKJIHGFED'].find((candidate) => !occupied.includes(candidate) && !mappings.includes(candidate + ':'))
    if (letter === undefined) throw new Error('No free drive letter')
    const drive = letter + ':'
    const driveCwd = drive + String.raw`\orchard\plum`
    command('subst.exe', [drive, backing(ctx.profile)])
    let mapped = true
    try {
      log(ctx.profile, 'drive', driveCwd, uid)
      log(ctx.profile, 'share', share, uid.replace(/1$/, '2'))
      await scan(ctx, 'full')
      const mounted = result(ctx, 'mounted full')
      command('subst.exe', [drive, '/D'])
      mapped = false
      const newCwd = driveCwd + String.raw`\fig`
      log(ctx.profile, 'new-drive', newCwd, uid.replace(/1$/, '3'))
      const args = { source: { kind: 'windows' }, cwds: [newCwd, share] }
      const answers: unknown = await ctx.page.evaluate(`window.__TAURI_INTERNALS__.invoke('git_common_dirs', ${JSON.stringify(args)}).then((reply) => reply.dirs)`)
      ctx.info('Git replies for absent drive and share', JSON.stringify(answers))
      await scan(ctx, 'incremental')
      const unmounted = result(ctx, 'unmounted incremental')
      const original = mounted.find(({ cwd }) => cwd === driveCwd)
      assert.equal(original?.saved, true)
      assert.deepEqual(unmounted.find(({ cwd }) => cwd === driveCwd), original)
      assert.deepEqual(answers, [false, false])
      for (const cwd of [newCwd, share]) {
        assert.deepEqual(unmounted.find((grouping) => grouping.cwd === cwd), { cwd, project: cwd, saved: false })
      }

      command('subst.exe', [drive, backing(ctx.profile)])
      mapped = true
      await scan(ctx, 'incremental')
      const remounted = result(ctx, 'remounted incremental')
      assert.deepEqual(remounted.find(({ cwd }) => cwd === newCwd), { cwd: newCwd, project: original.project, saved: true })
    } finally {
      if (mapped) command('subst.exe', [drive, '/D'])
      assert.ok(!command('subst.exe', []).includes(drive + '\\:'), 'Drive mapping remains')
    }
  },
})
