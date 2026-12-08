// This check lives in scripts/app-check-m2/step-detail.ts.
import stepDetail from '../../app-check-m2/step-detail.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(stepDetail)
