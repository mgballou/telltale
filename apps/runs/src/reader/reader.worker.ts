// The reader's web worker. Vite bundles it from `start-reader.ts`.
// The app's tsconfig has the DOM lib, not the WebWorker one, so `self` is typed as a
// window here. In a worker it is the worker's scope, whose `postMessage` takes its
// transfer list in an options object.

import type { Port } from './bridge'
import { runReaderWorker } from './worker-main'

const port: Port = {
  postMessage(message, transfer) {
    self.postMessage(message, { transfer })
  },
  addEventListener(type, handler) {
    self.addEventListener(type, handler)
  },
  removeEventListener(type, handler) {
    self.removeEventListener(type, handler)
  },
}

runReaderWorker(port)
