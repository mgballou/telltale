// This check lives in scripts/app-check-m1/files.ts.
import files from '../../app-check-m1/files.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(files)
