import { defineConfig } from 'vitest/config'

import { namesFailedTests } from '../../scripts/pre-push/failed-tests.mjs'

export default defineConfig({
  plugins: [namesFailedTests()],
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Half the cores. At Vitest's default, all but one, two hyperthreads fight over each core:
    // the suite ran slower for it, and its slow tests took up to twice as long.
    maxWorkers: '50%',
    // These catch a test that hangs, and say nothing about speed: a busy machine can make
    // any test several times slower than an idle one.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
