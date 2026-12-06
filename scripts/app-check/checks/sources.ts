// This check lives in scripts/app-check-m1/sources.ts.
import check from '../../app-check-m1/sources.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(check)
