<div align="center">

<img src="docs/assets/mark.svg" width="64" alt="" />

<h1>Telltale</h1>

<p><strong>See what your coding agents did, and what each run cost.</strong></p>

<p>Telltale is a desktop app for exploring coding-agent runs. It reads the logs that Claude Code,<br />
Codex and Antigravity write on your own machine. This repository holds the app source for<br />contributors to build and improve it.</p>

</div>

<br />

<img src="docs/assets/index.png" alt="The Index. Six projects, each a galaxy of dots, one dot per run. A rail on the left totals est. $ and tokens and counts runs by model and source; a strip along the bottom shows runs per day; a tooltip shows one run." />

The Index. Each project is a galaxy, each dot one run. Color is the model, size is tokens.
The screenshots use sample data.

<img src="docs/assets/record.png" alt="The Record page for one run: its title, estimated cost and tokens; the river, a timeline with one dot per step colored by tool, two waits on the user marked in red and a 17m 57s idle gap folded out; and a strip of counts for steps, reads, commands, edits, web calls, sub-agents, turns and waits. The step table's panels are still empty." />

The Record page shows estimated cost, tokens and the run's steps. The river marks waits and
folds long idle gaps. The step table is still in progress.

---

## The product

Telltale helps people review coding-agent runs across projects. The desktop app reads the
logs that Claude Code, Codex and Antigravity keep on your own machine, including logs inside
WSL. This repository contains the desktop app source for contributors.

This source repository is for contributors. You can build the app here, run its checks and
help shape the product. It is not an end-user install guide; see [SETUP.md](SETUP.md) to set
up a contributor workspace.

## Build and check

Use Node.js 22, 24 or 26, pnpm 11 and Python 3.10 or newer in WSL2 on Windows. The Windows
app build also needs Rust and the MSVC build tools on Windows.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check
```

To build and open the Windows app from WSL2:

```sh
pnpm --filter runs run:win
```

[SETUP.md](SETUP.md) has the full contributor setup. [AGENTS.md](AGENTS.md) describes the
workspace and its code rules.

## Code map

| Path | Purpose |
| --- | --- |
| `packages/agent-logs` | Readers and shared log data types |
| `apps/runs` | Telltale desktop app |
| `apps/runs/wsl-reader` | Reader for logs inside WSL |
| `scratch/report` | Local report tool for development |
| `scripts/app-check` | Driver for checks against the built Windows app |

## License

MIT. See [LICENSE](LICENSE).
