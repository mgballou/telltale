// The WSL reader's outage check lives in scripts/app-check-m1/wsl-down.ts.
import wslDown from '../../app-check-m1/wsl-down.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck(wslDown)
