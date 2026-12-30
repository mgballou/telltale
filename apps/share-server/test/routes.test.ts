import { shareSummaryOf } from 'run-share'
import type { ShareSummary } from 'run-share'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { madeUpRun, plantedRun, SECRETS } from '../../../packages/run-share/test/made-up-run.js'
import { MAX_BODY_BYTES } from '../src/app.js'
import type { TestServer } from './server.js'
import { testServer } from './server.js'

interface Reply { id: string; url: string; expiresAt: string; deleteToken: string | null }

const base = shareSummaryOf(madeUpRun())
let made = 0
/** A summary no other test has sent. */
const fresh = (): ShareSummary => ({ ...base, wallMs: base.wallMs + (made += 1) })

let server: TestServer
beforeAll(async () => { server = await testServer() })
afterAll(async () => { await server.stop() })

const share = async (summary: unknown = fresh()): Promise<Reply> => (await server.post(summary)).json() as Promise<Reply>
const get = (path: string): Promise<Response> => fetch(`${server.url}${path}`)
const remove = (id: string, token: string | null): Promise<Response> =>
  fetch(`${server.url}/runs/${id}`, { method: 'DELETE', headers: token === null ? {} : { Authorization: `Bearer ${token}` } })
const rows = async (): Promise<number> => Number((await server.sql`SELECT count(*) AS n FROM runs`)[0]?.['n'])
const age = (id: string) => server.sql`UPDATE runs SET expires_at = now() - interval '1 second' WHERE id = ${id}`

describe('sharing a run', () => {
  it('gives a link that opens the page and the JSON', async () => {
    const summary = fresh()
    const response = await server.post(summary)
    expect(response.status).toBe(201)
    const reply = (await response.json()) as Reply
    expect(reply.id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(reply.url).toBe(`https://runs.example.com/r/${reply.id}`)
    expect(reply.deleteToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const life = Date.parse(reply.expiresAt) - Date.now()
    expect(life).toBeGreaterThan(3_400_000)
    expect(life).toBeLessThan(3_800_000)

    const page = await get(`/r/${reply.id}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toMatch(/^text\/html/)
    const json = await get(`/runs/${reply.id}`)
    expect(json.status).toBe(200)
    expect(await json.json()).toEqual({ id: reply.id, expiresAt: reply.expiresAt, run: summary })
  })

  it('gives the same id for the same run, with no token for the second sender', async () => {
    const summary = fresh()
    const first = await share(summary)
    const response = await server.post(summary)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ...first, deleteToken: null })
  })

  it('keeps one row when one run arrives twenty times at once', async () => {
    const before = await rows()
    const summary = fresh()
    const responses = await Promise.all(Array.from({ length: 20 }, () => server.post(summary)))
    const replies = (await Promise.all(responses.map((r) => r.json()))) as Reply[]
    expect(await rows()).toBe(before + 1)
    expect(new Set(replies.map((r) => r.id)).size).toBe(1)
    expect(responses.map((r) => r.status).sort()).toEqual([...Array<number>(19).fill(200), 201])
    expect(replies.filter((r) => r.deleteToken !== null)).toHaveLength(1)
  })

  it('stores only a hash of the delete token', async () => {
    const { id, deleteToken } = await share()
    const [row] = await server.sql`SELECT * FROM runs WHERE id = ${id}`
    expect(row?.['delete_token_hash']).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(deleteToken)
  })

  it('lets no planted secret reach the payload, the row, the JSON or the page', async () => {
    const summary = shareSummaryOf(plantedRun().record)
    const { id } = await share(summary)
    const [row] = await server.sql`SELECT summary FROM runs WHERE id = ${id}`
    const places = {
      payload: JSON.stringify(summary), row: String(row?.['summary']),
      json: await (await get(`/runs/${id}`)).text(), page: await (await get(`/r/${id}`)).text(),
    }
    for (const [place, text] of Object.entries(places)) {
      expect(text.length, place).toBeGreaterThan(1_000)
      for (const secret of [...SECRETS, 'PLANTED']) {
        const forms = [secret, JSON.stringify(secret).slice(1, -1), secret.replaceAll('<', '&lt;').replaceAll('>', '&gt;')]
        for (const form of forms) expect(text.includes(form), `${secret} in the ${place}`).toBe(false)
      }
    }
  })
})

describe('refusing an upload', () => {
  it('answers 422 to one extra text field, and names the field, the value and the rule', async () => {
    const before = await rows()
    const response = await server.post({ ...fresh(), title: 'Fix the login page of quiet-harbor before the demo' })
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: 'The summary was refused.', field: 'title', value: '"Fix the login page of quiet-harbor befo…', rule: 'not a field of this format',
    })
    expect(await rows()).toBe(before)
  })

  it('answers 400 to a body it cannot read', async () => {
    for (const body of ['', '{"version":1', 'version=1']) expect((await server.post(body)).status).toBe(400)
    const notText = await fetch(`${server.url}/runs`, { method: 'POST', body: new Uint8Array([0x22, 0xff, 0x22]) })
    expect(notText.status).toBe(400)
  })

  it('answers 413 to a body over the limit, whether or not it states its length', async () => {
    const big = ' '.repeat(MAX_BODY_BYTES + 1)
    expect((await server.post(big)).status).toBe(413)
    const body = new Blob([big]).stream()
    const streamed = await fetch(`${server.url}/runs`, { method: 'POST', body, duplex: 'half' } as RequestInit)
    expect(streamed.status).toBe(413)
  })

  it('answers 422 to too many steps, and takes the most the format allows', async () => {
    const step = { lane: 3, at: 4_000_000_000, ms: 4_000_000_000, category: 'Command', tool: 'web_search_call', failed: false } as const
    const most = { ...fresh(), steps: Array.from({ length: 20_000 }, () => step) }
    expect((await server.post(most)).status).toBe(201)
    const over = await server.post({ ...most, steps: [...most.steps, step] })
    expect(over.status).toBe(422)
    expect(await over.json()).toMatchObject({ field: 'steps', value: '20001 items', rule: 'a list of at most 20000' })
  })

  it('answers 429 once an address has used its uploads, and says when to come back', async () => {
    const limited = await testServer({ uploadsPerHour: 2, trustedProxies: 1 })
    try {
      const from = (address: string) => limited.post(fresh(), { 'X-Forwarded-For': address })
      expect((await from('203.0.113.5')).status).toBe(201)
      expect((await from('203.0.113.5')).status).toBe(201)
      const third = await from('203.0.113.5')
      expect(third.status).toBe(429)
      expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(3_500)
      expect((await from('198.51.100.7, 203.0.113.5')).status).toBe(429)
      expect((await from('203.0.113.6')).status).toBe(201)
    } finally {
      await limited.stop()
    }
  })
})

describe('ending a link', () => {
  it('deletes with the token, and the run is gone from every route', async () => {
    const { id, deleteToken } = await share()
    expect((await remove(id, deleteToken)).status).toBe(204)
    expect((await get(`/runs/${id}`)).status).toBe(404)
    expect((await get(`/r/${id}`)).status).toBe(404)
    expect((await remove(id, deleteToken)).status).toBe(404)
    expect(await server.sql`SELECT 1 FROM runs WHERE id = ${id}`).toHaveLength(0)
  })

  it('refuses to delete without the right token', async () => {
    const summary = fresh()
    const { id } = await share(summary)
    const other = await share()
    expect((await remove(id, null)).status).toBe(401)
    expect((await remove(id, other.deleteToken)).status).toBe(403)
    expect((await remove(id, String((await share(summary)).deleteToken))).status).toBe(403)
    expect((await get(`/r/${id}`)).status).toBe(200)
  })

  it('hides an ended run from every route before the row is swept', async () => {
    const { id, deleteToken } = await share()
    await age(id)
    expect((await get(`/runs/${id}`)).status).toBe(404)
    expect((await get(`/r/${id}`)).status).toBe(404)
    expect((await remove(id, deleteToken)).status).toBe(404)
  })

  it('gives a run shared again after its link ended a new id, token and life', async () => {
    const summary = fresh()
    const first = await share(summary)
    await age(first.id)
    const response = await server.post(summary)
    expect(response.status).toBe(201)
    const second = (await response.json()) as Reply
    expect(second.id).not.toBe(first.id)
    expect((await get(`/r/${first.id}`)).status).toBe(404)
    expect((await get(`/r/${second.id}`)).status).toBe(200)
    expect((await remove(second.id, first.deleteToken)).status).toBe(403)
    expect((await remove(second.id, second.deleteToken)).status).toBe(204)
  })
})

describe('what every answer holds', () => {
  it('tells robots and caches to keep nothing, and lets the page load nothing', async () => {
    const { id } = await share()
    for (const path of [`/r/${id}`, `/runs/${id}`, '/r/none', '/']) {
      const { headers } = await get(path)
      expect(headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(headers.get('cache-control')).toBe('no-store')
      expect(headers.get('referrer-policy')).toBe('no-referrer')
    }
    const policy = (await get(`/r/${id}`)).headers.get('content-security-policy')
    expect(policy).toMatch(/^default-src 'none'; style-src 'sha256-[\w+/=]+'; base-uri 'none'/)
    expect(policy).not.toContain('unsafe')
  })

  it('logs no body, token, id or address', async () => {
    const { id, deleteToken } = await share()
    await server.post({ ...fresh(), title: 'quiet-harbor' })
    await get(`/r/${id}`)
    await get(`/${id}`)
    await remove(id, deleteToken)
    const log = JSON.stringify(server.logged)
    expect(server.logged.length).toBeGreaterThan(4)
    expect(server.logged).toContainEqual({ method: 'GET', route: '/r/:id', status: 200, ms: expect.any(Number) as number })
    for (const secret of [id, deleteToken, 'quiet-harbor', '127.0.0.1']) expect(log).not.toContain(secret)
  })

  it('answers 500 and logs only a code when the database fails', async () => {
    const broken = await testServer()
    try {
      await broken.sql`DROP TABLE runs`
      const response = await broken.post(fresh())
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'The server failed. Try again later.' })
      expect(broken.logged).toContainEqual({ fault: '42P01' })
    } finally {
      await broken.stop()
    }
  })
})
