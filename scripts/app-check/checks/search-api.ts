// This check lives in scripts/app-check-m2/search-api.ts.
import searchApi from '../../app-check-m2/search-api.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(searchApi)
