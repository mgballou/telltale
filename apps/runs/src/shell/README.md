# The shell

## What is here

- `app-shell.tsx`: `AppShell`, the top bar over the screen, and `Esc` from Project back to the Index.
- `top-bar.tsx`: `TopBar`.
- `use-sources-summary.ts`: asks the reader for `getSourcesView` when the shell mounts, on `sources-changed` and on each scan event. It learns of a scan from `scan-started` and `scan-finished`, or from `getScanStatus` when the shell mounts mid-scan.
- `source-status.ts`: the dot rule. A running scan shows a neutral dot. Otherwise the worst source status shows: red for error, amber for warning, nothing for ok.
- `../routes/index.tsx`: hash routes `#/`, `#/project/<id>`, `#/run/<id>`, `#/compare`, `#/sources` and `#/delivery/<id>`, the breadcrumbs, and the placeholder screens.

## Choices made here

- **Router.** It is a small hash router, not React Router or TanStack Router. Five routes and two check pages do not need a library. Hash routes also work from the Tauri asset protocol with no rewrite.
- **The scan dot.** Besides red and amber dots, the button shows a dot during a scan: `sourceDot` adds `scanning`, drawn in `--rx-fg-dim` like the Badge's `scanning…`. The button keeps the dot's place when it is hidden, so the range tabs do not shift.
- **Dimmed tabs.** Off Index and Project, the whole group dims, the selected range too.
- **Breadcrumb leaves.** Project and Record read `Project` and `Run` until their screens fetch the real names. Record keeps the middle segment.
- **Window inset.** It is 0 on Windows, where the OS draws the title bar outside the webview. It is 72 px on macOS, which has not been run.
