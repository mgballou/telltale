#!/usr/bin/env node
// Records the built Windows app on the generated corpus and cuts the video.
// The logic lives in strict TypeScript in record.ts; Node strips the types.

import { main } from './record.ts'

process.exitCode = await main(process.argv.slice(2))
