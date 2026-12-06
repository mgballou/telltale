#!/usr/bin/env node
// Drives the built Windows Runs app from WSL. See scripts/app-check/host.ts and `--help`.
// The logic lives in strict TypeScript under scripts/app-check/; Node strips the types.

import { main } from './app-check/host.ts'

process.exitCode = await main(process.argv.slice(2))
