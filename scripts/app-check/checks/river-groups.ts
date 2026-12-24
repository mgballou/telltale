// This check lives in scripts/app-check-m2/river-groups.ts.
import riverGroups from '../../app-check-m2/river-groups.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(riverGroups)
