/// <reference lib="dom" />
// `share`: share a made-up run with a real share server on this PC, then take it back.
//
//   node scripts/app-check.mjs share
//
// The logs hold secrets in every text field. The app sends through the proxy below, which keeps
// each request as it came, can refuse one, and can lose the server's reply. The link is opened in a
// headless Edge. The app's own Open button is not pressed: it would open a tab in the person's
// browser.

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { openSources } from '../../app-check-m1/sources.ts'
import { SOURCES_CONFIG } from '../../app-check-m1/scan.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs', 'claude')
const RUN = 'claude_code:00000000-0000-4000-8000-000000000101'
const SECRETS = ['PLANTED', 'sk-ant-api03-EXAMPLEKEYEXAMPLEKEY', 'dana@example.com', 'quiet-harbor', 'open sesame']
const PLANT = ` PLANTED ${SECRETS.slice(1).join(' ')}`
/** The keys of a log line that hold a person's or an agent's own text. */
const TEXT_KEYS = new Set(['text', 'thinking', 'content', 'command', 'description', 'prompt', 'pattern', 'query', 'old_string', 'new_string', 'title', 'aiTitle', 'customTitle', 'summary', 'gitBranch', 'stdout', 'stderr'])
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']

function planted(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return TEXT_KEYS.has(key) ? value + PLANT : value
  if (Array.isArray(value)) return value.map((item) => planted(item, key))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, planted(item, name)]))
}

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
}

interface Request {
  readonly method: string
  readonly headers: string
  readonly body: Buffer
  /** The server's answer, whether or not the app got it. */
  reply: string
}

/** Passes requests to the share server. `next` changes what happens to the one that comes next. */
async function startProxy(server: string) {
  const seen: Request[] = []
  const state: { next: 'pass' | 'refuse' | 'lose' } = { next: 'pass' }
  const proxy = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const kept: Request = { method: request.method ?? '', headers: request.rawHeaders.join('\n'), body, reply: '' }
      seen.push(kept)
      const does = state.next
      state.next = 'pass'
      if (does === 'refuse') {
        response.writeHead(413).end()
        return
      }
      const headers: Record<string, string> = {}
      for (const name of ['content-type', 'authorization']) {
        const value = request.headers[name]
        if (typeof value === 'string') headers[name] = value
      }
      fetch(server + (request.url ?? ''), { method: kept.method, headers, ...(body.length === 0 ? {} : { body }) }).then(async (answer) => {
        kept.reply = await answer.text()
        if (does === 'lose') request.socket.destroy()
        else response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'text/plain' }).end(kept.reply)
      }).catch(() => { request.socket.destroy() })
    })
  })
  await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve) })
  return { seen, state, url: `http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`, stop: () => { proxy.close(); proxy.closeAllConnections() } }
}

/** Opens a link in a headless Edge with a profile of its own; returns the page and saves a picture. */
function inBrowser(ctx: CheckContext, link: string, name: string): string {
  const edge = EDGE.find((path) => existsSync(path))
  if (edge === undefined) throw new Error('Microsoft Edge is not where Windows puts it')
  const run = (...args: string[]): string => {
    const result = spawnSync(edge, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(ctx.profile, 'edge')}`, ...args, link], { encoding: 'utf8', timeout: 40_000 })
    return result.stdout
  }
  const picture = join(ctx.outDir, `${name}.png`)
  run('--window-size=1280,1400', '--hide-scrollbars', `--screenshot=${picture}`)
  if (!existsSync(picture)) throw new Error('Edge saved no picture of the link')
  ctx.info('picture of the link', `${name}.png`)
  return run('--dump-dom')
}

function noSecrets(text: string, where: string): void {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${where} holds the planted secret "${secret}"`)
}

/** Every file of the profile but the one that may hold the key. A file in use is skipped and counted. */
function filesHolding(profile: string, token: string): { readonly holding: string[]; readonly skipped: number } {
  let skipped = 0
  const holding = filesUnder(profile).filter((file) => {
    try {
      return statSync(file).size < 64 * 1024 * 1024 && readFileSync(file).includes(token)
    } catch {
      skipped += 1
      return false
    }
  })
  return { holding, skipped }
}

const field = (json: string, name: string): string => {
  const value: unknown = (JSON.parse(json) as Record<string, unknown>)[name]
  if (typeof value !== 'string') throw new Error(`The server's reply has no ${name}`)
  return value
}

export default defineCheck({
  description: 'Shares a made-up run with a share server on this PC, opens the link, deletes it and gets the "gone" page',
  prepare(profile) {
    const rootPath = join(profile, 'logs', '.claude', 'projects')
    cpSync(FIXTURES, rootPath, { recursive: true })
    for (const file of filesUnder(rootPath).filter((name) => name.endsWith('.jsonl'))) {
      const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line !== '')
      const changed = lines.map((line) => JSON.stringify(planted(JSON.parse(line))).replaceAll('/home/dev/projects/example-app', '/home/dana/projects/quiet-harbor'))
      writeFileSync(file, `${changed.join('\n')}\n`)
    }
    mkdirSync(join(profile, 'config'), { recursive: true })
    const source = { id: 'src-share', rootPath, runner: 'claude_code', label: 'made-up', host: { kind: 'windows' }, addedAt: Date.now(), lastScannedAt: null }
    writeFileSync(join(profile, 'config', SOURCES_CONFIG), `${JSON.stringify({ format: 1, sources: [source] }, null, 2)}\n`)
  },
  async run(ctx) {
    const { page, serverUrl } = ctx
    if (serverUrl === null) throw new Error('The host started no share server')
    const proxy = await startProxy(serverUrl)
    const via = new URL(proxy.url).host
    const press = (name: string) => page.getByRole('button', { name, exact: true }).click()
    const openRun = async (): Promise<void> => {
      await page.evaluate((hash) => { location.hash = hash }, `#/run/${encodeURIComponent(RUN)}`)
      await page.getByRole('button', { name: 'Share', exact: true }).waitFor()
    }
    try {
      await ctx.step('a run opens, and Share says where to set a server', async () => {
        await page.getByTestId('screen-index').waitFor()
        await openProject(ctx, 'double-click')
        await page.locator(`[aria-label="Runs"] tr[data-row-id="${RUN}"]`).click()
        await press('Share')
        await page.getByTestId('share-off').waitFor()
        await ctx.screenshot('share-1-off')
        await press('Open Sources')
        await page.getByRole('textbox', { name: 'Server address' }).fill(proxy.url)
        await press('Save')
        await page.locator('[data-testid="sharing-panel"][data-state="on"]').waitFor()
      })

      const shown = await ctx.step('the preview shows the page and all the data, and sends nothing', async () => {
        await openRun()
        await press('Share')
        await page.getByTestId('share-preview').waitFor()
        await page.frameLocator('[data-testid="share-page-frame"]').getByRole('heading', { level: 1 }).waitFor()
        await ctx.screenshot('share-2-preview')
        noSecrets(await page.getByTestId('share-fields').textContent() ?? '', 'The list of fields')
        noSecrets(await page.getByTestId('share-page-frame').getAttribute('srcdoc') ?? '', 'The previewed page')
        assert.match(await page.getByTestId('share-stays').textContent() ?? '', /PLANTED/, 'The run has no planted title, so this check proves nothing')
        await page.getByRole('tab', { name: 'Raw JSON' }).click()
        const raw = await page.getByTestId('share-raw').textContent() ?? ''
        await ctx.screenshot('share-3-raw')
        assert.equal(proxy.seen.length, 0, 'Something was sent before Send was pressed')
        return raw
      })

      await ctx.step('a refusal says why, keeps the preview and offers no useless second try', async () => {
        proxy.state.next = 'refuse'
        await press(`Send to ${via}`)
        const said = await page.getByTestId('share-error').textContent() ?? ''
        assert.match(said, /too large/)
        await ctx.screenshot('share-4-refused')
        assert.ok(await page.getByRole('button', { name: `Send to ${via}`, exact: true }).isDisabled())
        await press('Cancel')
        await press('Share')
        await page.getByTestId('share-preview').waitFor()
      })

      const first = await ctx.step('Send gives a link, and sent the bytes that were shown', async () => {
        await press(`Send to ${via}`)
        const link = await page.getByTestId('share-link').textContent() ?? ''
        await ctx.screenshot('share-5-sent')
        const request = proxy.seen.at(-1)
        assert.ok(request !== undefined && proxy.seen.length === 2)
        assert.ok(Buffer.from(shown, 'utf8').equals(request.body), 'The bytes sent are not the bytes shown')
        noSecrets(request.body.toString('utf8'), 'The body')
        noSecrets(request.headers, 'The headers')
        assert.equal(link, field(request.reply, 'url'))
        ctx.info('sent', `${String(request.body.length)} bytes, the same as shown`)
        return { link, token: field(request.reply, 'deleteToken') }
      })

      await ctx.step('the link opens in a browser', () => {
        const html = inBrowser(ctx, first.link, 'share-6-link')
        assert.match(html, /Claude Code ran for/)
        noSecrets(html, 'The shared page')
        return Promise.resolve()
      })

      await ctx.step('the run is listed, and its key is in one file only', async () => {
        await press('Done')
        await openSources(ctx)
        await page.locator('[data-testid="shared-run"][data-ended="false"]').waitFor()
        await page.getByTestId('sharing-panel').scrollIntoViewIfNeeded()
        await ctx.screenshot('share-7-list')
        assert.ok(!(await page.content()).includes(first.token), 'The delete key is in the page')
        const { holding, skipped } = filesHolding(ctx.profile, first.token)
        assert.deepEqual(holding.map((file) => file.slice(ctx.profile.length + 1)), [join('data', 'sharing.json')])
        const log = join(ctx.outDir, 'app-stderr.log')
        assert.ok(!existsSync(log) || !readFileSync(log, 'utf8').includes(first.token), 'The delete key is in the app log')
        ctx.info('files in use, not searched for the key', String(skipped))
      })

      await ctx.step('Delete takes it back, and the link is gone', async () => {
        await page.getByRole('button', { name: /^Delete .* from the server$/ }).click()
        await ctx.screenshot('share-8-delete')
        await press(`Delete from ${via}`)
        const row = page.locator('[data-testid="shared-run"][data-ended="true"]')
        await row.waitFor()
        assert.match(await row.textContent() ?? '', /Deleted/)
        await ctx.screenshot('share-9-deleted')
        assert.equal((await fetch(first.link)).status, 404)
        assert.match(inBrowser(ctx, first.link, 'share-10-gone'), /There is no run here/)
      })

      await ctx.step('a lost reply and a second Send leave one link', async () => {
        await openRun()
        await press('Share')
        proxy.state.next = 'lose'
        await press(`Send to ${via}`)
        assert.match(await page.getByTestId('share-error').textContent() ?? '', /did not answer/)
        const lost = field(proxy.seen.at(-1)?.reply ?? '{}', 'url')
        await press(`Send again to ${via}`)
        assert.equal(await page.getByTestId('share-link').textContent(), lost, 'The second Send made a second link')
        await ctx.screenshot('share-11-no-key')
      })
    } finally {
      proxy.stop()
    }
  },
})
