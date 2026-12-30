/** The routes. Nothing here logs a body, a token, a link's id or an address. */

import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { readShareSummary } from 'run-share'

import { CONTENT_SECURITY_POLICY } from './page/document.js'
import { endedPage } from './page/ended.js'
import { runPage } from './page/run.js'
import type { RunStore } from './store.js'
import { isRunId } from './store.js'
import { senderOf, uploadLimit } from './uploads.js'

/** Room for the most steps the format allows, each at its longest. */
export const MAX_BODY_BYTES = 3 * 1024 * 1024

export interface AppOptions {
  readonly store: RunStore
  readonly publicUrl: string
  readonly uploadsPerHour: number
  readonly trustedProxies: number
  readonly log: (line: Readonly<Record<string, string | number>>) => void
}

/** The path with the id taken out: the id is all it takes to read a run. */
function routeOf(path: string): string {
  if (path === '/runs') return path
  const [, first, , ...rest] = path.split('/')
  return (first === 'runs' || first === 'r') && rest.length === 0 ? `/${first}/:id` : 'other'
}

/** A database error can quote the row it refused, so only its code or name is kept. */
function faultOf(error: Error): string {
  const code: unknown = 'code' in error ? error.code : undefined
  return typeof code === 'string' && /^\w{1,40}$/.test(code) ? code : error.name
}

const GONE = { error: 'There is no run here. The link may have ended, or its sender deleted it.' }

export function shareApp({ store, publicUrl, uploadsPerHour, trustedProxies, log }: AppOptions): Hono {
  const app = new Hono()
  const uploads = uploadLimit(uploadsPerHour)

  app.use(async (c, next) => {
    const began = performance.now()
    await next()
    // The id in the address is the key to the run, so no cache keeps it and no link passes it on.
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Robots-Tag', 'noindex, nofollow')
    const ms = Math.round(performance.now() - began)
    log({ method: c.req.method, route: routeOf(c.req.path), status: c.res.status, ms })
  })

  app.onError((error, c) => {
    log({ fault: faultOf(error) })
    return c.json({ error: 'The server failed. Try again later.' }, 500)
  })
  app.notFound((c) => c.json({ error: 'There is nothing at this address.' }, 404))

  const limitUploads = async (c: Context, next: () => Promise<void>): Promise<Response | undefined> => {
    const socketAddress = getConnInfo(c).remote.address ?? 'unknown'
    const wait = uploads.take(senderOf(socketAddress, c.req.header('x-forwarded-for'), trustedProxies), Date.now())
    if (wait === 0) {
      await next()
      return undefined
    }
    c.header('Retry-After', String(wait))
    return c.json({ error: `Too many uploads from this address. Try again in ${String(wait)} seconds.` }, 429)
  }

  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: `The body is over ${String(MAX_BODY_BYTES)} bytes.` }, 413),
  })

  app.post('/runs', limitUploads, limitBody, async (c) => {
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await c.req.arrayBuffer()))
    } catch {
      return c.json({ error: 'The body is not JSON.' }, 400)
    }
    const read = readShareSummary(body)
    if (!read.ok) return c.json({ error: 'The summary was refused.', ...read.refusal }, 422)
    const { created, id, expiresAt, deleteToken } = await store.save(read.summary)
    return c.json({ id, url: `${publicUrl}/r/${id}`, expiresAt: expiresAt.toISOString(), deleteToken }, created ? 201 : 200)
  })

  app.get('/runs/:id', async (c) => {
    const id = c.req.param('id')
    const kept = isRunId(id) ? await store.find(id) : null
    if (kept === null) return c.json(GONE, 404)
    const run: unknown = JSON.parse(kept.summary)
    return c.json({ id: kept.id, expiresAt: kept.expiresAt.toISOString(), run })
  })

  app.get('/r/:id', async (c) => {
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY)
    const id = c.req.param('id')
    const kept = isRunId(id) ? await store.find(id) : null
    if (kept === null) return c.html(endedPage(), 404)
    const read = readShareSummary(JSON.parse(kept.summary))
    if (!read.ok) throw new Error('A stored run no longer fits the format.')
    return c.html(runPage({ summary: read.summary, expiresAt: kept.expiresAt, jsonUrl: `${publicUrl}/runs/${kept.id}` }))
  })

  app.delete('/runs/:id', async (c) => {
    const id = c.req.param('id')
    const token = /^Bearer +(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
    if (token === undefined) {
      c.header('WWW-Authenticate', 'Bearer')
      return c.json({ error: 'Send the delete token as "Authorization: Bearer <token>".' }, 401)
    }
    const outcome = isRunId(id) ? await store.remove(id, token) : 'gone'
    if (outcome === 'removed') return c.body(null, 204)
    if (outcome === 'gone') return c.json(GONE, 404)
    return c.json({ error: 'That token does not delete this run.' }, 403)
  })

  return app
}
