// One app-check command for the 10,000-run reader budgets. It writes one fictional
// corpus into the scratch profile, then measures both APIs through the built app.
// Run: node scripts/app-check.mjs budgets-api --corpus --timeout 300

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { seedWarmProfile } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import { runIndexApi } from './index-api.ts'
import { runSearchApi } from './search-api.ts'

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--corpus')) prepareCorpusProfile(profile, [])
  else seedWarmProfile(profile, ['--warm'])
}

async function run(ctx: CheckContext): Promise<void> {
  ctx.info('measurement', 'getIndexView and search through the built app reader client')
  await runIndexApi(ctx)
  await runSearchApi(ctx)
}

export default defineCheck({
  description: 'getIndexView and search budgets in one app-check run. --corpus uses the fictional 10,000-run corpus.',
  flags: ['--corpus'],
  prepare,
  run,
})
