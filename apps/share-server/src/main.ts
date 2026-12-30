/** `node dist/main.js`: reads the settings, starts the server, and stops it on a signal. */

import { startServer } from './serve.js'
import { settingsFrom } from './settings.js'

const settings = settingsFrom(process.env)
const server = await startServer(settings, (line) => {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...line }))
})
console.log(`Share server on http://${settings.host}:${String(server.port)}, links start with ${settings.publicUrl}/r/`)

const stop = (): void => {
  void server.stop().then(() => process.exit(0))
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
