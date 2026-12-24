// This check lives in scripts/app-check-m2/project-api.ts.
import projectApi from '../../app-check-m2/project-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(projectApi)
