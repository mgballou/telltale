# Telltale contributor guide

Telltale is a desktop app for reviewing coding-agent runs. This pnpm workspace builds the
app, its log readers and its optional sharing server. Reading local logs requires no server.
In the desktop app, **Send** contacts the configured sharing server, and **Delete** contacts
the server that hosts the shared run.

## Workspace map

- `packages/agent-logs` holds the readers. Its core entry point is pure TypeScript; `/node`
  and `/tauri` provide I/O adapters.
- `apps/runs` holds the Tauri desktop app.
- `apps/runs/wsl-reader` holds the Node reader for logs inside WSL.
- `scratch/report` is a local development report tool.
- `scripts/app-check` drives checks against the built Windows app.
- `scripts/app-check-mac` opens the built Mac app on a GitHub runner.

## Build and check

Use Node.js 22, 24 or 26 and pnpm 11. `pnpm install`, then `pnpm check` runs lint, type
checks and every package's tests. While iterating, run one test file with:

```sh
pnpm --filter <package> exec vitest run <file>
```

`pnpm install` also sets `core.hooksPath` to `.githooks`. The commit hook refuses AI
attribution, then runs your clone's own `.git/hooks/commit-msg` if there is one.

Before a push, the hook runs lint and type checks on the whole repo, then only the tests
the branch's changes reach. A change to a `package.json`, the lockfile, a tsconfig or a
Vitest config runs the full `pnpm check`; a change to the Tauri crate runs `check:rust`.
Set `RUNS_PRE_PUSH_FULL=1` to run every check. An install that is already up to date skips
`prepare`, so in an older clone run `pnpm run prepare` once. The setting is shared by every
worktree of a clone, so a worktree on a branch cut before the hook existed runs no hooks
until it merges `main`.

A failed push ends by naming each failed test on stderr, the only part of a hook's output that
`positronic push` shows. A new Vitest config adds `namesFailedTests()` from
`scripts/pre-push/failed-tests.mjs` for this.

The time limits in the Vitest configs catch a test that hangs; many agents share this kind of
machine, so a test must not depend on finishing fast. A test of speed counts processor time
(`process.cpuUsage()`) or a ratio to a calibration pass, since a busy machine stretches the
wall clock.

`pnpm --filter runs run:win` builds and opens the Windows app from WSL2. It needs Rust and
the MSVC build tools on Windows. `pnpm --filter runs check:rust` runs rustfmt, Clippy and
Rust tests through `apps/runs/scripts/win.py`.

Rust embeds the esbuild bundle of `apps/runs/wsl-reader/`. Run
`pnpm --filter runs build:wsl-reader` before a direct Cargo command. The Windows helper and
`pnpm --filter runs build` do this for you.

`.github/workflows/mac.yml`, started by hand, builds the Mac app on a GitHub runner, then opens
it from its `.dmg` and compares its counts with a made-up corpus
(`scripts/app-check-mac/open.ts`). The Rust tests marked `target_os = "macos"` run only there.
Mac bundle settings are in `apps/runs/src-tauri/tauri.macos.conf.json`.

`node scripts/app-check.mjs <check>` drives the built app through the WebView2 DevTools port
and exits 1 naming a failed step. See `scripts/app-check/README.md`. It writes screenshots
and recordings outside the repo. It needs Windows Node 26 at `C:\Program Files\nodejs\node.exe`;
recording also needs `ffmpeg` and `ffprobe` in WSL.

## Code rules

- Packages live under `packages/`; apps live under `apps/`. TypeScript is strict and uses
  NodeNext modules.
- Keep the `packages/agent-logs` core pure: no Node built-ins or I/O. A test checks this.
- Unmeasured usage or cost is a tagged value with a reason, never `0` or `null`.
- Put `Est. $` before each usage figure shown on screen, with tokens beside it.
- The UI reaches the reader only through `readerClient(transport)` in
  `apps/runs/src/reader/client.ts`. The wire carries no file path or byte offset.
- Fixtures are fictional. Never commit real logs, session ids, project names or figures from
  someone's logs. `scripts/app-check-m2/corpus.ts` writes sample data for checks and
  recordings outside the repo.

## Build and app-check notes

- `node scripts/app-check.mjs scan --cold` reads every log and needs `--timeout 300`. The
  default allows 30 seconds per wait and about 210 seconds for the whole check. A stopped
  check can hold the shared lock until its process ends.
- `win.py` and `app-check.mjs` share one lock file for builds and app checks
  (`RUNS_BUILD_LOCK` names another). Do not wrap either in a second `flock` on that file.
- Under load, WSL may fail to start a Windows program (`UtilAcceptVsock ... accept4 failed
  110`). `win.py` retries a start up to four times. Windows-to-WSL calls can also take
  minutes; logs inside WSL are read by a Node process inside WSL.
- Keep machine-specific notes in an untracked `CLAUDE.local.md`.
