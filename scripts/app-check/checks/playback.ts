// This check lives in scripts/app-check-m2/playback.ts.
import playback from '../../app-check-m2/playback.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(playback)
