// This check lives in scripts/app-check-m1/sources-api.ts.
import sourcesApi from '../../app-check-m1/sources-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(sourcesApi)
