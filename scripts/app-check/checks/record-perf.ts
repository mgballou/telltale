// This check lives in scripts/app-check-m2/record-perf.ts.
import recordPerf from '../../app-check-m2/record-perf.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(recordPerf)
