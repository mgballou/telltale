# Telltale desktop app (`apps/runs`)

This folder contains Telltale's Tauri desktop client, built with React, Vite and strict
TypeScript. The app name is kept in `src/app-name.ts` and
`src-tauri/tauri.conf.json`; `test/app-name.test.ts` checks the window title and page title
match.

## Build and open on Windows

Use WSL2 on Windows with Node.js 22, 24 or 26, pnpm 11, Rust and the MSVC build tools.
From the workspace root, build and launch the app with:

```sh
pnpm --filter runs run:win --detach
```

To build without launching:

```sh
pnpm --filter runs build:win
```

The Windows helper in `scripts/win.py` runs Vite in WSL and Windows Cargo on a Windows
filesystem. It serializes Windows builds and app checks with the shared build lock. Do not
wrap it in another `flock` on the same lock.

## Look at the delivery screen

`Did it ship?` on a run opens the delivery screen. To see its three answers over made-up logs
in a browser, with the real reader and no Windows build:

```sh
pnpm --filter agent-logs build && pnpm --filter runs dev
# then open http://localhost:1420/test/delivery-preview/index.html
```

`node scripts/app-check-m2/delivery-corpus.ts --out <folder>` writes the same logs for the
built app; `--fixed` adds the fix and the run that tried it.

## Checks

```sh
pnpm --filter runs test
pnpm --filter runs typecheck
pnpm --filter runs check:rust
```

`check:rust` runs formatting, Clippy and Rust tests through the Windows helper. Before a
direct Cargo command, build the embedded WSL reader bundle:

```sh
pnpm --filter runs build:wsl-reader
```

For checks against the running app, screenshots and recordings, see
[`scripts/app-check/README.md`](../../scripts/app-check/README.md).

This workspace builds the desktop app and its local reader components. Server behavior is
not defined here.
