# Set up Run Explorer

This file is for an agent. Hand it over with "set this up for me". Each step is a command
to run and the output that proves it worked. Stop at the first step that fails, and tell
the person which step and what it printed.

Run every block in a bash shell inside WSL2 on Windows. Shell state does not carry between
separate tool calls, so `cd` into the clone at the start of each block that needs it.

## 1. Check what the machine has

```sh
uname -r                                   # contains "microsoft" (WSL2)
node --version                             # v22, v24 or v26
corepack --version                         # prints a version
python3 --version                          # 3.10 or newer
git --version                              # prints a version
ls /mnt/c/Users/*/.cargo/bin/cargo.exe     # prints one path
```

If a check fails, stop and tell the person what to install:

- Not in WSL2: the app builds only from WSL2 on Windows. On macOS or Linux, skip to step 5,
  the report, which runs anywhere Node does.
- Node 22, 24 or 26 inside WSL, from nodejs.org or their version manager. Corepack ships with
  Node; `corepack enable` turns it on (step 3).
- Rust on Windows: the person runs the installer from <https://rustup.rs> in Windows, and
  accepts the Visual Studio C++ build tools it offers. An agent in WSL cannot click through it.

## 2. Find the logs

```sh
ls -d ~/.claude/projects ~/.codex/sessions ~/.gemini/antigravity-cli 2>/dev/null
```

Go on if it prints at least one folder. These are where Claude Code, Codex and Antigravity
keep their logs. If it prints nothing, ask the person where their logs are; they can add
any folder in the app's Sources screen later.

## 3. Clone and install

```sh
cd ~
git clone https://github.com/mgballou/run-explorer.git
cd run-explorer
corepack enable
pnpm install --frozen-lockfile
```

The last line ends with `Done in`.

## 4. Build and open the app

```sh
cd ~/run-explorer
pnpm --filter runs run:win --detach
```

The first build takes several minutes while Rust fetches and builds its crates. The command
returns once the app has started, and the Runs window opens on Windows. Ask the person to
confirm that they see it.

In the window, the Index fills in as the first scan reads the logs. About 14 GB of logs took
80 seconds. `Sources` in the top bar lists the folders it found, with the files and size of
each.

To open it again later without a rebuild:

```sh
cd ~/run-explorer && pnpm --filter runs run:win --detach --no-build
```

## 5. The report, without the app

This runs on any machine with Node 22 or newer, and reads the same logs:

```sh
cd ~/run-explorer
pnpm --filter scratch-report start --html
```

It prints, per tool and period, the runs, sub-agents, steps, tokens and est. $, and writes
an offline page to `~/.cache/runs-scratch/report.html`. A second run reads only what
changed, so it finishes in a few seconds.

## Done

Tell the person: the app is built, how to open it again (step 4's last command), and that
it only reads their logs and sends nothing anywhere.
