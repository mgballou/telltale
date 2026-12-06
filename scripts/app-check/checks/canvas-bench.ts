// This check lives in scripts/app-check-m2/canvas-bench.ts.
import canvasBench from '../../app-check-m2/canvas-bench.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(canvasBench)
