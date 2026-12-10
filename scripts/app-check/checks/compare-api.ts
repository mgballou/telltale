// This check lives in scripts/app-check-m2/compare-api.ts.
import compareApi from '../../app-check-m2/compare-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(compareApi)
