<div align="center">

<img src="docs/assets/mark.svg" width="64" alt="" />

<h1>Run Explorer</h1>

<p><strong>See every coding-agent run on your machine, and what each one cost.</strong></p>

<p>Run Explorer reads the session logs that Claude Code, Codex and Antigravity already<br />
write to your disk. It draws each project as a galaxy with one dot per run, and opens<br />
any run to show its steps, its waits and its estimated cost.</p>

<p>
<a href="https://github.com/mgballou/run-explorer/actions/workflows/check.yml"><img src="https://github.com/mgballou/run-explorer/actions/workflows/check.yml/badge.svg" alt="Check" /></a>
<img src="https://img.shields.io/badge/Windows-WSL2-8b7cf6" alt="Windows with WSL2" />
<img src="https://img.shields.io/badge/license-MIT-8b7cf6" alt="MIT" />
</p>

</div>

<br />

<img src="docs/assets/index.png" alt="The Index. Six projects, each a galaxy of dots, one dot per run. A rail on the left totals est. $ and tokens and counts runs by model and source; a strip along the bottom shows runs per day; a tooltip shows one run." />

The Index. Each project is a galaxy, each dot one run. Color is the model, size is tokens.
The logs here are made up.

<img src="docs/assets/record.png" alt="The Record page for one run: its title, estimated cost and tokens; the river, a time line with one dot per step colored by tool, two waits on the user marked in red and a 17-minute idle gap folded out; and a strip of counts for steps, reads, commands, edits, web calls, sub-agents, turns and waits. The step table's panels are still empty." />

The Record page for one run, estimated dollars first. The river draws each step on a time
line, marks where the run waited on you, and folds long idle gaps away. The empty panels
are where the step table goes next.

---

## What it does

|  | | |
| :-: | --- | --- |
| <img src="docs/assets/icon-sources.svg" width="22" alt="" /> | **Finds your logs** | Looks in the folders each tool writes to, on Windows and inside WSL, with no typing. Add or remove a folder at any time. |
| <img src="docs/assets/icon-index.svg" width="22" alt="" /> | **Index** | Every project's galaxy on one canvas, for the last day, week, month or all time. Scroll to zoom, double-click a galaxy to fly to it, hover a dot to see the run. |
| <img src="docs/assets/icon-record.svg" width="22" alt="" /> | **Record** | One run: its title, project and model, est. $ and tokens, and counts of steps, tool calls, sub-agents, turns and waits. |
| <img src="docs/assets/icon-cost.svg" width="22" alt="" /> | **Estimated cost** | Prices each run from its token counts and the model's list price. A run on a model with no price is counted, not dropped: totals read `$X+ (N unpriced)`. |
| <img src="docs/assets/icon-search.svg" width="22" alt="" /> | **A fast second look** | The first scan builds an index on disk. After that, a launch reads only the files that changed. |
| <img src="docs/assets/icon-local.svg" width="22" alt="" /> | **Stays on your machine** | It only reads. Nothing is uploaded, and it needs no account or API key. |

**Why use it**

- **You run more agents than you can watch.** The Index shows a month of runs at once, so the long, costly or stuck ones stand out.
- **You use more than one tool.** Claude Code, Codex and Antigravity runs sit side by side, in the same units.
- **Your plan hides the dollar figure.** Est. $ tells you what the same work would cost at list prices.

**Status:** early. The Sources screen, the Index (galaxies, zoom, rail, tooltip, day strip) and search work, and so does the Record page's header and river of steps. Next comes the Record page's step table. The Project and Compare screens are not built yet. The app is built and tested on Windows, with logs inside WSL.

---

## What you need

| | Requirement | Why |
| --- | --- | --- |
| **System** | Windows 10 or 11 with WSL2 | The app is a Windows program; the build runs from WSL. |
| **Node.js** | 22, 24 or 26 inside WSL, with `corepack` | The workspace, the build, and the reader for logs inside WSL. |
| **pnpm** | 11 (`corepack enable` gives the pinned one) | Installs and runs the workspace. |
| **Python** | 3.10 or newer inside WSL | The Windows build helper. |
| **Rust** | `rustup` on Windows, with the MSVC build tools | Builds the app with Tauri. |
| **WebView2** | Comes with Windows 11 and current Windows 10 | Draws the app's window. |
| **Logs** | From Claude Code, Codex or Antigravity | What it reads. Defaults: `~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/antigravity-cli`. |

There is no installer yet: you build the app from source.

---

## Run it

```sh
git clone https://github.com/mgballou/run-explorer.git
cd run-explorer
corepack enable
pnpm install
pnpm --filter runs run:win
```

The last command builds the app and opens it. The first build takes a few minutes while
Rust fetches its crates. The window opens on your logs; the first scan of a large history
can take a minute or two, and the galaxies fill in as it goes.

`--detach` returns as soon as the app starts. `--no-build` opens the last build.

**No Windows?** The report runs anywhere Node does, and prints counts by tool and period
for the logs on that machine:

```sh
pnpm --filter scratch-report start --html
```

It writes an offline page to `~/.cache/runs-scratch/report.html`.

---

## Set it up with an agent

Hand [SETUP.md](SETUP.md) to your agent and say "set this up for me". Each step there ends
with a check.

---

## Developing

```sh
pnpm install
pnpm check    # lint, types and tests
```

[AGENTS.md](AGENTS.md) is the guide for agents working on the code.

| Folder | Holds |
| --- | --- |
| `packages/agent-logs` | The log readers: parse, assemble runs, price them, keep the scan index |
| `apps/runs` | The desktop app: Tauri, React and a Canvas renderer |
| `apps/runs/wsl-reader` | The reader that runs inside WSL for logs stored there |
| `scratch/report` | The command-line report |
| `scripts/app-check` | Drives the built Windows app for checks, screenshots and recordings |

---

## License

MIT. See [LICENSE](LICENSE).
