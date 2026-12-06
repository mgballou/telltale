// This check lives in scripts/app-check-m2/index.ts.
import index from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(index)
