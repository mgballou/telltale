import { defineConfig } from 'vitest/config'

import { namesFailedTests } from '../pre-push/failed-tests.mjs'

export default defineConfig({
  plugins: [namesFailedTests()],
  test: {
    include: ['test/**/*.test.ts'],
    // As in the other two configs: `pnpm check` runs this suite beside the app's, and the
    // limit catches a hang, not a slow machine.
    maxWorkers: '50%',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
