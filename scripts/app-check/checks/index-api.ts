// This check lives in scripts/app-check-m2/index-api.ts.
import indexApi from '../../app-check-m2/index-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(indexApi)
