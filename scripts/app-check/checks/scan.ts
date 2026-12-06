// This check lives in scripts/app-check-m1/scan.ts.
import scan from '../../app-check-m1/scan.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(scan)
