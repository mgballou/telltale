// This check lives in scripts/app-check-m2/corpus-check.ts.
import corpus from '../../app-check-m2/corpus-check.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(corpus)
