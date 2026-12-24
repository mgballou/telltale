// This check lives in scripts/app-check-m2/steps.ts.
import steps from '../../app-check-m2/steps.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(steps)
