// This check lives in scripts/app-check-m1/counts.ts.
import check from '../../app-check-m1/counts.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(check)
