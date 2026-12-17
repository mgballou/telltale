# scratch-report

Local scratch runner that exercises `agent-logs` and `agent-logs/node` against
your local log folders (`~/.claude/projects`, `~/.codex/sessions`,
`~/.gemini/antigravity-cli`, overridable via `--claude`, `--codex`, `--agy`).

Outputs counts and timings only; real log content never leaves the machine.
It retires once the Runs app shows the same numbers.

**Status: not retired yet.** `node scripts/app-check.mjs counts`
compares the built app's index with this report's on the same logs. Files (2,819)
and runs (1,187, the same per runner) match. Projects do not: the app has 228, this report
227. One folder with an empty `.git` folder inside another repository got no usable `git`
answer in the app's cold scan, so the app keeps it as a project of its own; `git` today, run
the app's way, folds it into the parent as this report does. This report retires when the app agrees on projects too.

## Runs

- `pnpm --filter scratch-report start --runs` assembles every Claude Code run
  whose files changed in the last 30 days (`--days N` to change that) in
  summary mode. It prints runs, sub-agents, steps by category, turns, waits,
  total wait time, active time, tokens, est. $, the count of runs that break
  token conservation (should be 0), and the time taken. The largest run's id
  goes to stderr, so the counts on stdout are safe to paste.
- `pnpm --filter scratch-report start --run claude_code:<session id>` prints
  one run in full mode: each turn, each step (time, category, tokens), each
  wait and idle gap, each sub-agent, the hour groups, and the peak RSS.
  It prints times, counts and lengths, never a prompt, path or command.

## Scan index

- `pnpm --filter scratch-report start --index` loads the snapshot at
  `~/.cache/runs-scratch/index.json` (`--index-file <path>` to move it),
  brings it up to date through `ScanIndex` with a Node `ScanHost` (`git` via
  `child_process`, `agy` rows via `readAgySummaries`), prints progress about
  once a second, and saves the snapshot. `--full` forgets the snapshot first.
- It prints the snapshot's size and JSON parse time, the files read and
  their bytes, runs by runner, runs changed and removed, projects and the
  `cwd`s folded into another project, `git` calls, problems by kind, the
  est. $, and the time taken. A snapshot from another `PRICES_VERSION` prints
  how many entries it repriced on load.
- To see an incremental scan without live logs moving under it, point
  `--claude`, `--codex` and `--agy` at a copy of `packages/agent-logs/fixtures/runs/`.

## The HTML report

- `pnpm --filter scratch-report start --html` brings the scan index up to
  date (the same pass as `--index`, and it saves the snapshot), then prints
  per runner and period (last 7 days, last 30 days, all time) the runs,
  sub-agents, steps, tokens and est. $, and per runner the files, root and
  sub-agent files, size, malformed lines and unknown events. A run belongs to
  the period its start falls in. Est. $ reads `$X+ (N unpriced)` when N runs
  used a model with no price.
- It writes `~/.cache/runs-scratch/report.html` (`--html-file <path>` to move
  it): the same tables plus one row per project for the last 30 days, with
  worktrees folded. The page has no script and loads nothing, so it opens
  offline. Project names appear only there, never on stdout.
- `--full` forgets the snapshot first, as with `--index`.

## Keeping copies

Until the app's Sources screen has its "Keep a copy" panel, this walks the storage engine on
the fictional corpus: estimate, copy with a never-copy pattern, add a pattern and delete what
it matches, then prune one run's logs and open it from the copy. It refuses any folder the
corpus writer did not make.

```sh
node scripts/app-check-m2/corpus.ts --out /tmp/runs-corpus --spec-dataset
pnpm --filter scratch-report storage /tmp/runs-corpus /tmp/runs-storage
```

