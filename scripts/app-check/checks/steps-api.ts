// This check lives in scripts/app-check-m2/steps-api.ts.
import stepsApi from '../../app-check-m2/steps-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(stepsApi)
