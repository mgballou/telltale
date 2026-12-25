# Table

`Table` is the one data grid that the Project runs table, the Record step table, `CompareTable` and `SourcesTable` build on.

## What the check measured

The `table` check passed on 1 Dec 2026 (`20261201T054155Z-table`). In the fling, no frame ran long and no long task ran: every frame landed on the display's refresh, about 17.5 ms. The wheel figures vary with load. Other agents' builds held the PC's load average near 23 during that run. Sorting all 3,120 rows took 87 ms from click to paint. At most 37 rows are ever in the page.

The three faults it caught:

- Wheeling past the last row scrolled the screen around the table. The viewport now sets `overscroll-behavior: contain`, and the check fails if the page moves.
- The focus ring covered the selected row's accent, so a row chosen with the keyboard looked merely hovered. While the ring shows, the accent widens to 4px.
- `$3.28+ (3 unpriced)` ran past its 128px column.

Open questions:

- **Retry.** The error state could offer a retry, but the props have no callback for it. The error bar shows only the message.
- **Row height.** Rows are meant to be 28 to 34px, but TITLE may wrap to two lines, which need 45px. The Project runs table sets `rowHeight` to 45 with `fixedRows`, so no row is measured and a kept scroll offset lands on the same rows. The step table's rows are 30px.
- **Wait rows.** Should the whole wait row be red, or only the tool and summary?
- **Scrollbars.** WebView2 draws its default light scrollbars, with arrows. That belongs to the app shell, not to `Table`.

## The table check

```bash
node scripts/app-check.mjs table --build
```

It opens `#/gallery`, scrolls to the Table section and:

1. Counts 3,120 rows in the step table (`aria-rowcount`) and checks that only a window of them is in the page.
2. Measures the header (28px) and rows (28 to 34px), and checks that every number column is right-aligned: header and cells, with each cell's text ending on the cell's padding.
3. Scrolls the step table top to bottom twice and reports frames per second and the slowest frame. The first pass uses real mouse-wheel input. The second pass is a steady four-second fling. A frame counter in the page also counts frames where the rows left a blank gap, and long tasks. A pass fails under 50 fps, over a 100 ms frame, or on any blank frame.
4. Checks that the header stays pinned and the last row shows at the bottom.
5. Clicks `tokens` (descending), clicks again (ascending), and checks the order at both ends of all 3,120 rows. It then sorts the runs table by `WALL` and back, under its caller's control.
6. Hovers a run with the real pointer. Moves the selection with Up, Down, End, Page Up and Home, and fires the row action with Enter.
7. Checks the wait row (red text, no dot) and the loading, empty and error states.

It saves seven stills to `~/.cache/run-explorer-lab/app-check/<time>-table/`.

When other agents hold the shared lock, pass `--lock-timeout 2700 --timeout 450`. `host.ts` starts its driver deadline (6 × `--timeout` + 30 s) before the lock wait, so with the default 30 s a long queue prints "The driver did not finish in time" before the app even starts. The check still runs once it gets the lock, but it has no deadline left. Each worktree builds into the same `target\debug\runs.exe`, so build into a target of your own and point the check at it:

```bash
RUNS_CARGO_TARGET_DIR='C:\Users\<user>\AppData\Local\run-explorer-build\target-rx-m1-table' pnpm --filter runs build:win
node scripts/app-check.mjs table --exe 'C:\Users\<user>\AppData\Local\run-explorer-build\target-rx-m1-table\debug\runs.exe' --lock-timeout 2700 --timeout 450
```

## How it is built

| Part | Source | Notes |
|---|---|---|
| Markup | shadcn/ui `table`, ported by hand (`shadcn-table.tsx`) | One element per part and the `data-slot` names. Tokens replace shadcn's sizes and colors. |
| Sort | `@tanstack/react-table` 9.3 (`useTable`, `rowSortingFeature`, `createSortedRowModel`) | One column at a time. There is no unsorted step. A number column sorts descending first, and a text column ascending. `sort` and `onSortChange` make it controlled. A row whose `sortKey` is null (an unmeasured figure) sorts last both ways. |
| Rows | `@tanstack/react-virtual` 3.14 | `virtualize` windows the rows inside one `<table>`, with a spacer row above and below. A row is at least 30px. A cell that wraps makes its row taller, and the virtualizer measures it, unless `fixedRows` gives every row `rowHeight`. `onScroll` and `initialScrollTop` let a caller put a table back where it was. |
| Keyboard | Bespoke | The `<table>` is one Tab stop (`role="grid"`, `aria-activedescendant`). Up and Down move the selection. Home, End, Page Up and Page Down jump. Enter fires `onRowClick`. Each sortable header is a button. A focused header or control in a cell keeps its own keys. |

TanStack Table 9 replaced v8's `useReactTable` and `getSortedRowModel` with `useTable`, a `tableFeatures({...})` registry and `createSortedRowModel()`. The packages ship their own agent notes under `node_modules/@tanstack/react-table/skills/`.

The Table tracks a row selected by the keyboard in its own state. `selectedRowId` seeds that state and moves it whenever the caller changes it. There is no callback for a selection change, so the caller learns of a choice only through `onRowClick`.
