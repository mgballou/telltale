# Run Explorer

A pnpm workspace for a desktop app that reads coding-agent session logs (Claude Code, Codex, Antigravity) and shows each run. `packages/agent-logs` holds the readers, `apps/runs` the Tauri app, `scratch/report` a command-line report, and `scripts/app-check` a driver for the built Windows app.

## Run and check

- `pnpm install`, then `pnpm check` for lint, types and every package's tests. While iterating, run one file: `pnpm --filter <package> exec vitest run <file>`.
- `pnpm --filter runs run:win` builds and opens the Windows app from WSL; `pnpm --filter runs check:rust` runs rustfmt, clippy and the Rust tests. Both call `apps/runs/scripts/win.py`, which runs Windows `cargo.exe` with its target folder on the Windows disk.
- Rust embeds the esbuild bundle of `apps/runs/wsl-reader/`. Run `pnpm --filter runs build:wsl-reader` before any direct `cargo` command; `win.py` and `pnpm --filter runs build` do it for you.
- `node scripts/app-check.mjs <check>` drives the built app over the WebView2 DevTools port and exits 1 naming the failed step (`scripts/app-check/README.md`). It writes screenshots and recordings outside the repo. It needs Windows Node 26 at `C:\Program Files\nodejs\node.exe`, and `ffmpeg` and `ffprobe` in WSL for `--record`.

## Conventions

- Packages live under `packages/`, apps under `apps/`. TypeScript is strict, with NodeNext modules in the package.
- `packages/agent-logs` has three entry points: the pure core (no Node built-ins, no I/O), `/node` and `/tauri`. Keep the core pure; a test checks it.
- Unmeasured is a value, never zero: a usage or cost the logs do not give is a tagged variant with a reason, not `0` or `null`.
- Est. $ leads every usage figure on screen, with tokens beside it.
- The UI reaches the reader only through `readerClient(transport)` in `apps/runs/src/reader/client.ts`. The wire carries no file path or byte offset.
- Fixtures are made up. Never commit a real log, a real session id, a real project name or figures from someone's logs. `scripts/app-check-m2/corpus.ts` writes a fictional corpus for checks and recordings, outside the repo.
- Work lands as pull requests off `main`. An agent never merges its own pull request.

## Traps

- `node scripts/app-check.mjs scan --cold` reads every log and needs `--timeout 300`. The default allows 30 s a wait and about 210 s for the whole check; a stopped check can hold the shared lock until its process ends.
- `win.py` and `app-check.mjs` share one lock file for builds and app checks (`RUNS_BUILD_LOCK` names another). Do not wrap either in a second `flock` on the same file: the inner lock waits on the outer one forever.
- Under load, WSL can fail to start a Windows program (`UtilAcceptVsock ... accept4 failed 110`). `win.py` retries a start up to four times. A call from Windows into WSL can also time out for minutes; that is why logs inside WSL are read by a Node process inside WSL, not over `\\wsl.localhost`.
- Machine-specific notes belong in an untracked `CLAUDE.local.md`, which git ignores.
