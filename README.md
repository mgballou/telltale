<div align="center">

<img src="docs/assets/mark.svg" width="64" alt="" />

<h1>Telltale</h1>

<p><strong>See what your coding agents did, and about what each run cost.</strong></p>

<p>Telltale is a desktop app that reads the logs Claude Code, Codex and Antigravity<br />
already write on your own machine. Reviewing local logs needs no account or server.</p>

<p>Optional sharing uses a server you set under <strong>Sources</strong>.
<strong>Send</strong> contacts that server, and <strong>Delete</strong> contacts the server that
hosts the shared run.</p>

<p><a href="#install-on-windows">Install on Windows</a> · <a href="#on-a-mac">On a Mac</a> · <a href="#what-it-reads">What it reads</a> · <a href="#build-and-check">Build it</a></p>

</div>

<br />

<img src="docs/assets/index.png" alt="The Index: six made-up projects drawn as circles of colored dots, one dot for each of 1,070 runs, with an estimated total of $3,198.79, a list of models and a chart of runs per day" />

The Index draws each project as a circle and each run as a dot: color is the model, size is
tokens. It opens on the last 30 days; choose **All** to see every run. Every screenshot here uses
made-up logs.

## What you can do today

- **Find a run.** Hover a dot to see its title, estimated cost and tokens. Press `Ctrl+K` (the
  app's label says `⌘K`) to search runs, files and tools within the date range in the top bar.
  Drag across the strip at the bottom to narrow the Index and its totals.
- **Open a project.** Double-click its circle. See its totals, a table of its runs you can sort,
  and charts by day or week.
- **Read a run step by step.** Click a run in a project. The timeline marks each step, each
  sub-agent and each wait on you, and folds long idle gaps. The table lists every step with
  `Est. $` and tokens. Pick one to see its command and output, its edit or the file it read.
- **Ask "Did it ship?"** on a run's page. Telltale follows the change through its commits, pull
  request, reviews and merge, and says where it stopped.
- **Compare two periods.** In a project, choose **Compare periods** to see runs, tokens, active
  time, `Est. $`, waits on you, and the mix of models and tools. You can switch to all projects
  there.

<img src="docs/assets/record.png" alt="A run called Plan invoice PDFs, at an estimated $3.72: a timeline of 164 steps with two sub-agents, two waits and a 17m 57s idle gap folded, a table of steps with cost and tokens, and step 11, a git command, open with its output" />

A run with one step open.

<img src="docs/assets/delivery.png" alt="The Did it ship? page reads Not shipped: attempt 1 was handed over, a review asked for changes, and no correction followed" />

"Did it ship?" on a change that a review refused and nobody fixed. Telltale reads the `git` and
`gh` commands your agents ran, so it misses a merge you made in the browser. A merge alone
leaves the outcome **Unknown**. Record whether someone used the change and how it went.

## What it reads

| Agent | Folder in your home folder |
| --- | --- |
| Claude Code | `.claude/projects` |
| Codex | `.codex/sessions` |
| Antigravity | `.gemini/antigravity-cli` |

On Windows, Telltale looks for these folders once, at first launch, and only inside WSL distros
that are running. Add any others on **Sources** with **Add folder**.

- **It works on local logs.** It reads the folders listed on Sources and never changes a log. It
  asks your own Git which repository a run belongs to. It does not ask GitHub: "Did it ship?"
  knows only what the logs show and what you record.
- **Dollar figures are estimates**, from list prices built into the app. They are not your bill.
  When a log holds no usage, or the app has no price for a model, the cost shows as `—`, not `$0`,
  and a total shows `+` and how many runs it leaves out.
- **Agents delete old logs.** To hold on to them, turn on **Keep a copy in app storage** on
  Sources. It is off until you do.

## Install on Windows

1. Get `Telltale_0.1.0_x64-setup.exe` from
   [Releases](https://github.com/mgballou/telltale/releases). If no release is there yet,
   [build the file](apps/runs/README.md#build-the-installer).
2. If your agents run in WSL, open a WSL window now and leave it open. Telltale looks for their
   logs once, the first time it opens, and only while WSL runs.
3. Open the setup file. It is not signed, so Windows may say "Windows protected your PC". Choose
   **More info**, then **Run anyway**, and follow the steps.
4. Open **Telltale** from the Start menu, if the setup has not opened it already.
5. For agents that run on Windows itself, or if Telltale did not find your WSL logs, open
   **Sources**, choose **Add folder**, and pick each folder you have, such as
   `C:\Users\<you>\.claude\projects` or
   `\\wsl.localhost\Ubuntu\home\<you>\.claude\projects`.

It installs for you alone and asks for no admin rights. You need no Node.js, Rust or copy of this
repository. If the PC lacks WebView2, the setup file downloads it from Microsoft.

## On a Mac

GitHub builds an unsigned Mac app for Apple silicon and Intel;
[step 6 of SETUP.md](SETUP.md#6-get-the-mac-app-and-open-it) says how to get it and open it.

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
| `scripts/app-check-mac` | Opens the built Mac app on a GitHub runner |

## License

MIT. See [LICENSE](LICENSE).
