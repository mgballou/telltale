// This check lives in scripts/app-check-m2/record.ts.
import record from '../../app-check-m2/record.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(record)
