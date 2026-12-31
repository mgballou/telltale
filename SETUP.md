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

The app window should be titled **Telltale**. You can read local logs without a server.
To enable optional sharing, set a server address under **Sources**. **Send** contacts that
server, and **Delete** contacts the server that hosts the shared run.

## 5. Run Rust checks when changing the host app

```sh
pnpm --filter runs check:rust
```

This runs formatting, Clippy and Rust tests through the Windows build helper. Do not call
Cargo directly before building the WSL reader bundle:

```sh
pnpm --filter runs build:wsl-reader
```

## 6. Get the Mac app and open it

GitHub builds the Mac app; you need no build tools. It opens on Apple silicon and Intel Macs
with macOS 13.3 or newer.

1. Sign in to GitHub. In this repository open **Actions**, then **Mac app**. To make a fresh
   build, choose **Run workflow** and wait for it to finish.
2. Open the newest run with a green check. Under **Artifacts**, download `telltale-mac`. If the
   browser leaves a `.zip`, double-click it.
3. Open the `.dmg` inside and drag **Telltale** onto **Applications**.
4. The app is not signed, so macOS blocks a downloaded copy. Open **Terminal** and run this once
   for each copy you download:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Telltale.app
   ```

   It removes the mark macOS puts on downloads, for this app only. Run it only on a copy you
   downloaded from this repository.
5. Open **Telltale** from Applications.

The app looks for `~/.claude/projects`, `~/.codex/sessions` and `~/.gemini/antigravity-cli` and
scans the ones it finds. If your projects are in Documents, Desktop or Downloads, macOS may ask
whether Telltale may read that folder: it asks Git which repository each run belongs to. Git is
optional. Without Homebrew's or MacPorts' Git, or Apple's developer tools, worktrees show as
separate projects.

## Finished

The contributor workspace is ready when `pnpm check` passes and the desktop app opens with a
Telltale window title. For app checks and recordings, see `scripts/app-check/README.md`.
