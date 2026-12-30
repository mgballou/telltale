import { resolve } from 'node:path'

import { defineConfig } from 'vitest/config'

import { namesFailedTests } from '../../scripts/pre-push/failed-tests.mjs'

export default defineConfig({
  plugins: [namesFailedTests()],
  // The source, not the build, so a change to run-share reaches these tests.
  resolve: {
    alias: {
      'run-share/page': resolve(import.meta.dirname, '../../packages/run-share/src/page/index.ts'),
      'run-share': resolve(import.meta.dirname, '../../packages/run-share/src/index.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    // These catch a test that hangs, and say nothing about speed.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
