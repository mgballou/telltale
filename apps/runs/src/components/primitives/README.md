# Primitives

`Button`, `Badge`, `Chip`, `KeyHint`, `Tabs`, `Select`, `Input`, `Modal`, `Checkbox`, `ColorLegend` and `Tooltip` (the run card over the field, the step card over the river): the app's shared controls.

## The gallery check

```bash
node scripts/app-check.mjs gallery --build
```

It opens `#/gallery` (nothing in the top bar links to it), forces each hover and focus cell over CDP, checks computed colors, saves seven stills to `~/.cache/run-explorer-lab/app-check/<time>-gallery/`, and runs the keyboard checks. It last passed on 30 Nov 2026 (`20261201T033312Z-gallery`, 141 s, most of it spent waiting for the shared lock).

The three faults it caught:

- **No hover style showed.** WebView2 on this PC reports `(hover: hover)` and `(pointer: fine)` as false, even with a mouse. Tailwind v4 wraps `hover:` in that media query. `src/styles/tokens.css` now defines `hover` as plain `:hover`. Every later screen depends on this.
- **No focus ring showed.** Tailwind v4's `outline-none` sets `--tw-outline-style: none`, and `focus-visible:outline-2` reuses that variable. The controls now set `focus-visible:outline-solid`.
- **Focus did not return to a Modal's opener.** Radix does this only for its own `Dialog.Trigger`. The Modal now records the opener when `open` turns true.

## How each was built

| Primitive | Base | Notes |
|---|---|---|
| `Button` | `shadcn add button` | 28px `md`, 22px `sm`, square `icon`. A loading `icon` button shows only the spinner. |
| `Badge` | `shadcn add badge` | Inline status text. The props have no switch for a framed form. |
| `KeyHint` | Bespoke | `inline` is a `<kbd>`. A clickable one is a framed button named by `label`. `hud` and `snapBadge` are `aria-hidden`. |
| `Tabs` | `shadcn add tabs` (Radix) | A switcher with no panels. Selection follows focus. Arrow keys, Home and End, and disabled tabs are skipped. |
| `Select` | shadcn's Select shape (Radix) | A 24px trigger with a muted prefix, and a flat popup list. Not in the gallery yet. |
| `Input` | `shadcn add input` | `onChange` hands back the string. |
| `Modal` | `shadcn add dialog` (Radix) | Focus trap, Esc, and focus back to the opener. Centered by layout, not `translate`, so its hairlines stay crisp. |
| `Checkbox` | `shadcn add checkbox` (Radix) | Restyled flat with tokens: a 14px box and a hairline outline. The rail's SOURCE rows. |
| `Tooltip` | Bespoke | The run and step cards over a Canvas dot (a dot is no DOM node, so Radix Tooltip does not fit), and through `useHoverTip` a string card for a DOM trigger, named by its `aria-describedby`. Placed before paint, 14 px from the anchor, flipped and clamped 4 px inside the window. |
| `Chip` | Bespoke | A filter pill, 22px. A removable one ends in an `×` button that also takes Backspace and Delete. |
| `ColorLegend` | Bespoke | A `<ul>` of 7 px dots, or a dashed line for a mark drawn as dashes, with 11 px labels. One row that wraps when narrow. |

`Modal` has a `bare` form for the search palette: no header row (the title is for screen readers), no padding, no dimming backdrop, and the panel sits high in the window.

The shadcn CLI imported `cn` from an unrelated npm package named `cn`, because the app had no `lib/utils`. `src/lib/utils.ts` now supplies `cn` (`clsx` and `tailwind-merge`), and tailwind-merge knows the type-scale sizes, so `text-data` is not dropped beside `text-rx-fg`.

`--rx-backdrop` (`rgba(11, 13, 17, 0.72)`) is a token in `tokens.ts` and `tokens.css`.

Open questions:

- A destructive confirm opens with focus on `×`, the first control. Should it open on Cancel?
- Borders at rest are faint: `#262A33` on `#111318` is about 1.3:1. Active (1px `#D4D8E0`) and focus (2px white) look alike.
- `Badge` has no prop for its framed form, and `+18 -9` has no prop for an accessible label.
