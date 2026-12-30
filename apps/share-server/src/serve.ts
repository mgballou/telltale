/** Starts the server on a database, and stops it cleanly. */

import { serve } from '@hono/node-server'

import { shareApp } from './app.js'
import type { AppOptions } from './app.js'
import { connect, migrate } from './database.js'
import type { Settings } from './settings.js'
import { runStore } from './store.js'

/** How often the rows of ended links are deleted. Until then no route shows them. */
const SWEEP_MS = 60 * 1000

export interface RunningServer {
  readonly port: number
  stop(): Promise<void>
}

export async function startServer(settings: Settings, log: AppOptions['log']): Promise<RunningServer> {
  const sql = connect(settings.databaseUrl)
  try {
    await migrate(sql)
    const store = runStore(sql, settings.linkLifeSeconds)
    const sweep = (): void => {
      store.sweep().then(
        (removed) => { if (removed > 0) log({ swept: removed }) },
        () => { log({ fault: 'sweep' }) },
      )
    }
    const { publicUrl, uploadsPerHour, trustedProxies, host: hostname, port } = settings
    const app = shareApp({ store, publicUrl, uploadsPerHour, trustedProxies, log })
    return await new Promise((resolve, reject) => {
      const server = serve(
        // A sender gets half a minute for the whole request, so slow ones cannot pile up.
        { fetch: app.fetch, hostname, port, serverOptions: { requestTimeout: 30_000, headersTimeout: 10_000 } },
        (info) => {
          sweep()
          const timer = setInterval(sweep, SWEEP_MS)
          resolve({
            port: info.port,
            async stop() {
              clearInterval(timer)
              await new Promise((done) => server.close(done))
              await sql.end({ timeout: 5 })
            },
          })
        },
      )
      server.once('error', reject)
    })
  } catch (error) {
    await sql.end({ timeout: 0 })
    throw error
  }
}
