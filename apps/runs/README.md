# Runs (`apps/runs`)

Tauri v2 desktop shell for Runs using React, Vite, Tailwind CSS (`src/styles/tokens.css`), and strict TypeScript.

The app name (`Runs`) is kept in two paired places:
- `src/app-name.ts` (`APP_NAME`)
- `src-tauri/tauri.conf.json` (`productName` and `app.windows[0].title`)

## Build and launch from WSL

Build the frontend and Windows executable (`runs.exe`), then launch it:

```bash
pnpm --filter runs run:win --profile /tmp/runs-profile
```

The command waits until you close the window. Add `--detach` to return as soon as the app starts, or `--no-build` to launch the last build.

Build only (debug with embedded `dist/`):

```bash
pnpm --filter runs build:win
```

Pass `--release` to build the release profile instead:

```bash
pnpm --filter runs build:win --release
```

The helper `scripts/win.py` runs Vite in WSL, runs Windows `cargo.exe` with `CARGO_TARGET_DIR` on native Windows NTFS (`C:\Users\<user>\AppData\Local\run-explorer-build\target`), and serializes heavy Rust work under `~/projects/.worktrees/.locks/browser.lock`.

## Smoke check

Build, launch with a scratch profile in Windows `%TEMP%`, read the window over the WebView2 DevTools port, save a screenshot outside the repo, and close the app:

```bash
pnpm --filter runs smoke:win
```

Add `--no-build` to check the last build. It prints the OS window title, the top-left text, the profile folders, the time from launch to a ready page, and the screenshot path. `driver/smoke-cdp.ts` runs under Windows Node 26, which strips TypeScript types itself. `scripts/app-check.mjs` (see `scripts/app-check/README.md`) now runs named checks, screenshots, timings and recordings.

## Lock and interop notes

- `scripts/win.py` takes `~/projects/.worktrees/.locks/browser.lock` itself for every cargo run and for the whole smoke check (`RUNS_BUILD_LOCK` names another file; `scripts/app-check.mjs` takes the same one). Do not wrap it in another `flock` on that file: the inner lock would wait on the outer one forever.
- Under heavy load, WSL can fail to start a Windows program and print `UtilAcceptVsock ... accept4 failed 110`. `win.py` retries such a start up to four times.

## Host commands

The webview cannot run `git` or open SQLite, so three read-only Rust commands in `src-tauri/src/host/` do it. `src/reader/host.ts` wraps them as the app's `ScanHost`.

- `git_common_dirs(source, cwds)` returns git's common dir for each `cwd`, or `null`. For a WSL source, one `wsl.exe -d <distro> --exec sh -c` call loops over every `cwd` inside the distro, because the logs record Linux paths. For a source on the Windows disk, it runs `git.exe` once per `cwd`. `AppScanHost.gitCommonDir` groups calls made in the same turn of the event loop into one batch, and asks for each `cwd` only once.
- `agy_summaries(root)` copies `conversation_summaries.db` and its `-wal` file to a fresh temp folder, opens the copy read-only with `rusqlite`, reads every row, and deletes the copy. It takes no SQLite lock on the live files, so a running `agy` keeps writing.
- `wsl_sources()` lists the distros with `wsl.exe -l -v` and asks each running one for `$HOME`. It returns the three default roots as `\\wsl.localhost\<distro>\...` paths. It never starts a stopped distro.

`source` is `{ "kind": "wsl", "distro": "Ubuntu", "home": "/home/<user>" }` or `{ "kind": "windows" }`. A source's config stores that mapping. To run the three commands on the real logs against the built app, use `node scripts/app-check.mjs host`.

## The reader

The UI talks to the reader through one client, `readerClient(transport)` in `src/reader/client.ts`, with the types in `src/reader/api.ts`. The reader is `ScanIndex` in a web worker (`src/reader/reader.worker.ts`). It answers `rescanSources`, `cancelScan` and `getScanStatus`, and sends the scan events. The calls not built yet answer `internal`.

Tauri does not reach into a worker, so the window relays the worker's reads (`src/reader/bridge.ts`, `src/reader/tauri-services.ts`) to five commands in `src-tauri/src/reader.rs`:

- `reader_list`, `reader_stat` and `reader_read` read inside the fs plugin's scope and nowhere else. A read is one IPC call, and a listing carries each file's size and time, so a rescan with nothing new needs almost no `stat` calls.
- `reader_snapshot_read` and `reader_snapshot_write` keep the index in `<data>/scan-index.json`. A write goes to a temp file, then a rename. The webview has no write access.

The reader loads the snapshot before it answers a call, rescans every source on launch, and scans a newly added folder on its own. It saves the snapshot after any scan that changed the index, including a cancelled one. To run it on the real logs in the built app, use `node scripts/app-check.mjs scan --cold`, then `scan --warm`.

## Profile isolation (`RUNS_PROFILE`)

Set `RUNS_PROFILE=<dir>` (or pass `--profile <dir>` to `scripts/win.py run`) to isolate every folder the app writes:

- `<dir>/config` — app configuration
- `<dir>/data` — scan index snapshot and app data
- `<dir>/webview2` — WebView2 user data folder

When `RUNS_PROFILE` is unset or blank, the app uses the OS default Tauri config/data directories.

## Checks and clean

- Workspace lint, typecheck, and Vitest tests:
  ```bash
  pnpm check
  ```
- Rust formatting, lints, and unit tests:
  ```bash
  pnpm --filter runs check:rust
  ```
- Clean Cargo target directory and `apps/runs/dist`:
  ```bash
  pnpm --filter runs clean:win
  ```

## Build timings

Measured on this PC on 30 Nov 2026 (debug build, `--features custom-protocol`, target folder on the Windows disk, source read over `\\wsl.localhost`):

| Step | Time |
|---|---|
| First build, empty target folder (includes downloading crates) | 3 min 33 s: Rust 211.6 s, Vite 1.5 s |
| Rebuild after touching `src-tauri/src/lib.rs` | 30 s: Rust 28.0 s, Vite 2.4 s |
| Launch to the shell's DOM being readable over DevTools | 1.1 s |
| `runs:first-paint` mark inside the page | 161 ms |

The load average was above 10 during these runs, from other agents' work, so a quiet machine should be faster.
