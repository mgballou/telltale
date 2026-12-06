// The demo check (`scan-video`) lives in scripts/app-check-m1/record.ts.
import check from '../../app-check-m1/record.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(check)
