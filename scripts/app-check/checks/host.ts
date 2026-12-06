// This check lives in scripts/app-check-m1/host.ts.
import host from '../../app-check-m1/host.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(host)
