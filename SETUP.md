# Set up a Telltale contributor workspace

This guide is for an agent or contributor preparing the source tree to build and check
Telltale. Run the commands in WSL2 on Windows unless a step says otherwise. Each step has a
check; stop at the first failure and report the step and its output.

## 1. Check the tools

```sh
uname -r
node --version
corepack --version
python3 --version
git --version
```

Use WSL2 on Windows. Telltale's desktop shell is a Windows app; the source build starts in
WSL2. Use Node.js 22, 24 or 26, pnpm 11, and Python 3.10 or newer. The Windows build also
needs Rust and the MSVC build tools installed on Windows. Confirm that `uname -r` contains
`microsoft`, and that each version command prints a version.

## 2. Get the source and install dependencies

Clone the repository using the URL supplied by the project maintainer. From the checkout
root, run:

```sh
corepack enable
pnpm install --frozen-lockfile
```

The install should finish with `Done in ...`. Keep the checkout path for the next steps.

## 3. Run the workspace checks

```sh
pnpm check
```

This runs lint, type checks and the package tests. It should exit with status 0.

For one package while iterating, use its test script, for example:

```sh
pnpm --filter runs test
```

## 4. Build and open the desktop app

```sh
pnpm --filter runs run:win --detach
```

This builds the app and starts it on Windows. The command should report that the app started.
To open the last build again without rebuilding, add `--no-build`:

```sh
pnpm --filter runs run:win --detach --no-build
```

The app window should be titled **Telltale**. This workspace builds the desktop app and
its local reader. Server behavior is not documented here.

## 5. Run Rust checks when changing the host app

```sh
pnpm --filter runs check:rust
```

This runs formatting, Clippy and Rust tests through the Windows build helper. Do not call
Cargo directly before building the WSL reader bundle:

```sh
pnpm --filter runs build:wsl-reader
```

## Finished

The contributor workspace is ready when `pnpm check` passes and the desktop app opens with a
Telltale window title. For app checks and recordings, see `scripts/app-check/README.md`.
