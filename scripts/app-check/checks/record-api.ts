// This check lives in scripts/app-check-m2/record-api.ts.
import recordApi from '../../app-check-m2/record-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(recordApi)
