// Records the name of each failed test, so the pre-push hook can say it again at the end of
// a failed push. A test's output is long and goes to stdout, which some push tools drop.
//
// Every Vitest config adds `namesFailedTests()`. It does nothing unless the hook set
// TELLTALE_FAILED_TESTS to a file, so it changes no other run and keeps Vitest's reporters.

import { appendFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')

const firstLine = (error) => String(error?.message ?? error).split('\n')[0]

/** One line for each failure Vitest ends a run with. */
export function failureLines(testModules, unhandledErrors) {
  const lines = []
  for (const module of testModules) {
    const file = relative(ROOT, module.moduleId)
    for (const error of module.errors()) lines.push(`${file}: ${firstLine(error)}`)
    for (const suite of module.children.allSuites()) {
      for (const error of suite.errors()) lines.push(`${file} > ${suite.fullName}: ${firstLine(error)}`)
    }
    for (const test of module.children.allTests('failed')) {
      lines.push(`${file} > ${test.fullName}: ${firstLine(test.result().errors?.[0] ?? 'failed')}`)
    }
  }
  for (const error of unhandledErrors) lines.push(`outside any test: ${firstLine(error)}`)
  return lines
}

export function namesFailedTests(file = process.env['TELLTALE_FAILED_TESTS']) {
  return {
    name: 'telltale:failed-tests',
    configureVitest({ vitest }) {
      if (!file) return
      vitest.config.reporters.push({
        onTestRunEnd(testModules, unhandledErrors) {
          const lines = failureLines(testModules, unhandledErrors)
          if (lines.length) appendFileSync(file, `${lines.join('\n')}\n`)
        },
      })
    },
  }
}
