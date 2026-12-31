# app-check

Drives the built Windows Telltale app from WSL.

```bash
node scripts/app-check.mjs smoke                 # launch, read, screenshot, print time to first paint, close
node scripts/app-check.mjs smoke --record 5      # also save a 5 s MP4 of the window
node scripts/app-check.mjs gallery               # every primitive state, screenshots and keyboard checks
node scripts/app-check.mjs failures --timeout 120  # a made-up run of 2,500 steps: its seven failures by strip, key, button and switch
node scripts/app-check.mjs keyboard --spec-dataset --timeout 60  # find a project, open a run and come back by keys alone; Tab through every screen; a contrast theme
node scripts/app-check.mjs canvas-bench          # RendererCore on generated dots: bench, idle frames, resizes, 0 x 0
node scripts/app-check.mjs installed --exe <installed runs.exe> --bare-path --timeout 40  # an installed app, made-up logs, no network
node scripts/app-check.mjs --list                # the checks
node scripts/app-check.mjs scan --cold           # an option after the check name goes to the check (Check.flags)
node scripts/app-check.mjs --help                # every option
```

A failed check exits 1 and prints `FAILED at step "<name>": <reason>`. A usage mistake exits 2.

## The Windows desktop

`runs.exe` cannot open a window in Windows session 0, and a shell with no desktop terminal behind it (a service, a boot task) reaches that session. Before anything else the script asks Windows which session the shell reaches. It asks each socket in `/run/WSL/` at the same time. If this shell does not reach a desktop, or has not answered 2 s after another socket did, it sets `WSL_INTEROP` to the first socket that does, and says so. If none is, it fails at step `desktop session` and reports Windows free memory.

## What it does

1. `scripts/app-check.mjs` (WSL Node) takes `browser.lock`, then starts `driver.ts` under Windows Node 26 (`/mnt/c/Program Files/nodejs/node.exe`). Node strips the TypeScript types itself.
2. The driver launches `runs.exe` with `RUNS_PROFILE=<scratch folder in Windows %TEMP%>` and `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<free port>`, attaches Playwright with `chromium.connectOverCDP`, and runs the check. It gives the webview 30 s to appear, apart from `--timeout`, and stops as soon as the app exits. The app's error output goes to `app-stderr.log` in the output folder; a failed check prints its last 20 lines, and the app's exit code if the app has gone. The driver launches the app, so one clock times launch to first paint.
3. It prints one line per step, timing, screenshot and recording, then stops the app (`taskkill /T`) and deletes the scratch profile (`--keep-profile` keeps it).
4. With `--record <s>`, the driver saves CDP `Page.startScreencast` frames. The host joins them with `ffmpeg` (H.264, 30 fps) and measures the file with `ffprobe`. The recording shows the webview, not the OS window frame, and lasts at least `<s>` seconds.

Screenshots and recordings go to `~/.cache/run-explorer-lab/app-check/<UTC time>-<check>/` (`--out` or `APP_CHECK_OUT` changes the root). The script refuses an output folder inside the repo.

Windows Node needs `playwright-core`. The first run installs the version pinned in `windows/package.json` into `C:\Users\<user>\AppData\Local\run-explorer-build\check`. It needs no browser download: it attaches to WebView2. Keep that pin equal to the `playwright-core` dev dependency here (a test checks it).

## Check an installed app

`--exe <path>` drives any `runs.exe`, an installed one included. `--bare-path` gives the app
Windows system folders as its whole `PATH`, so it cannot lean on Node, Rust or anything else a
developer installed. The `installed` check needs both. It copies the fixture logs into the
scratch profile, and fails if the app lists any other folder, if one of its processes holds a
TCP connection off the PC during a 90 s watch, if a query of that watch fails, or if the page or the webview's net log names an
outside address or name lookup. The watch starts after the window is up; the net log runs from
the start of the webview, into a folder with a space in its name. The check does not see a lookup or UDP packet from `runs.exe` itself.

The app must exist. Use `--build` (runs `apps/runs/scripts/win.py build`), or `pnpm --filter runs build:win`. The default is the debug build. If `RUNS_CARGO_TARGET_DIR` names a build folder (a Windows path), the check builds into it and launches from it.

## Check sharing

`node scripts/app-check.mjs share` shares a made-up run and takes it back. The host builds
`apps/share-server`, starts it in WSL on a free port with a Postgres of its own, and stops both
after (`companion.ts`). The app sends through a small proxy inside the check, which keeps the exact
bytes. The check compares them with the text in the preview, looks for the secrets planted in the
logs, opens the link in a headless Edge with its own profile, deletes the run in the app and opens
the link again. It never presses Open, which would put a tab in your own browser.

## Lock

The check takes `~/projects/.worktrees/.locks/browser.lock` and waits up to `--lock-timeout` seconds (default 120). If another agent holds it longer, the check fails with step `shared lock`. `--no-lock` skips it. Do not wrap `--build` in another `flock` on the same file: `win.py` takes it itself.

## Add a check

Add `checks/<name>.ts` that default-exports `defineCheck({ description, run(ctx) })`. The name is the command. `ctx` (see `check-api.ts`) gives a Playwright `page`, `step(name, fn)`, `screenshot(name)`, `timing`, `info`, `msFromLaunchToMark(mark)` and `windowTitle()`. A check runs under Windows Node: import only `node:` modules and Node-safe TypeScript with `.ts` extensions. Read timings from `performance.mark` names the app sets; the app has no test hooks.

## Typecheck and test

```bash
pnpm --filter app-check typecheck
pnpm --filter app-check test
```

The tests cover the parts (arguments, paths, event parsing, the ffmpeg list). Only a real run against `runs.exe` checks the whole.
