/** `pnpm --filter share-server dev`: the built server on a throwaway Postgres. */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { throwawayPostgres } from './postgres.ts'

const database = await throwawayPostgres()
console.log('Started a Postgres for this run of the server. Its data is deleted when you press Ctrl+C.')
const server = spawn(process.execPath, [fileURLToPath(new URL('../dist/main.js', import.meta.url))], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: database.url },
})

// Ctrl+C reaches the server too, and it stops itself. A plain kill reaches only this process.
process.on('SIGINT', () => undefined)
process.on('SIGTERM', () => { server.kill('SIGTERM') })
server.once('exit', (code) => {
  void database.stop().then(() => process.exit(code ?? 1))
})
