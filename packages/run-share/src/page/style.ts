/**
 * The page's one style sheet. The dark colors are the app's own (`apps/runs/src/tokens`);
 * the light ones are darker steps of the same hues, for a white page.
 */

export const STYLE = `
:root {
  color-scheme: light dark;
  --page: #FFFFFF; --panel: #F4F6F9; --rule: #DDE1E8; --text: #1A1E26; --dim: #596172; --link: #1D4ED8;
  --read: #2563EB; --command: #C2570C; --edit: #15803D; --web: #0D9488; --agent: #A21CAF; --other: #6B7280; --bad: #C81E1E;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #111318; --panel: #16191F; --rule: #2E333D; --text: #D4D8E0; --dim: #949BA9; --link: #8AB8FF;
    --read: #60A5FA; --command: #FB923C; --edit: #4ADE80; --web: #2DD4BF; --agent: #E879F9; --other: #9CA3AF; --bad: #F87171;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0 auto; max-width: 68rem; padding: 0 1rem 3rem;
  background: var(--page); color: var(--text);
  font: 400 0.9375rem/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
}
a { color: var(--link); text-underline-offset: 0.15em; }
:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; border-radius: 2px; }
header {
  display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 1.5rem;
  padding: 0.75rem 0; border-bottom: 1px solid var(--rule); color: var(--dim); font-size: 0.8125rem;
}
header p { margin: 0; }
h1 { margin: 2rem 0 0.5rem; max-width: 26ch; font-size: clamp(1.625rem, 1.2rem + 2vw, 2.25rem); line-height: 1.2; font-weight: 600; letter-spacing: -0.015em; text-wrap: balance; }
h2, caption { font-size: 1rem; line-height: 1.4; font-weight: 600; text-align: left; }
h2 { margin: 0 0 0.75rem; }
caption { padding: 0 0 0.5rem; }
.lead { margin: 0; max-width: 72ch; color: var(--dim); }
section, details { margin-top: 2.5rem; min-width: 0; }

.facts { display: flex; flex-wrap: wrap; gap: 1.25rem 2.5rem; margin: 1.75rem 0 0; }
.facts dt { color: var(--dim); font-size: 0.8125rem; }
.facts dd { margin: 0; }
.facts strong { display: block; font-size: 1.375rem; line-height: 1.3; font-weight: 600; }
.facts span { color: var(--dim); font-size: 0.8125rem; }

.timeline { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 0.875rem; padding: 0.875rem; background: var(--panel); border-radius: 6px; }
.rows { margin: 0; padding: 0; list-style: none; font-size: 0.8125rem; }
.rows li { display: flex; justify-content: space-between; gap: 0.75rem; height: 26px; line-height: 26px; white-space: nowrap; }
.rows .whose { align-items: flex-end; color: var(--dim); font-size: 0.75rem; line-height: 20px; }
.rows .whose:first-child { align-items: center; }
.rows span { color: var(--dim); font-variant-numeric: tabular-nums; }
.timeline svg { display: block; overflow: visible; }
.timeline text { fill: var(--dim); font-size: 0.75rem; }
.rule, .tick { stroke: var(--rule); }
.fold { fill: url(#hatch); }
.hatch { stroke: var(--dim); stroke-width: 1.5; opacity: 0.55; }
.timeline g rect { stroke-width: 1.5; }
.t-read { fill: var(--read); stroke: var(--read); }
.t-command { fill: var(--command); stroke: var(--command); }
.t-edit { fill: var(--edit); stroke: var(--edit); }
.t-web { fill: var(--web); stroke: var(--web); }
.t-agent { fill: var(--agent); stroke: var(--agent); }
.t-other { fill: var(--other); stroke: var(--other); }
.t-failed { fill: var(--bad); stroke: var(--bad); }
.t-wait { fill: var(--panel); stroke: var(--text); }
.t-lane { fill: var(--rule); stroke: var(--rule); }
.bar rect { stroke: none; }

.note { margin: 0.625rem 0 0; color: var(--dim); font-size: 0.8125rem; }

.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr)); gap: 0 3rem; }
table { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
th, td { padding: 0.375rem 0.75rem 0.375rem 0; border-bottom: 1px solid var(--rule); text-align: left; vertical-align: baseline; }
th:last-child, td:last-child { padding-right: 0; }
thead th { color: var(--dim); font-size: 0.8125rem; font-weight: 400; }
tbody th { font-weight: 500; }
.n { text-align: right; font-variant-numeric: tabular-nums; }
.bar { width: 30%; }
.bar svg { display: block; }
.failed { color: var(--bad); font-weight: 600; }
.dim { color: var(--dim); }
.keep { white-space: nowrap; }

summary { cursor: pointer; font-weight: 600; }
details table { margin-top: 0.75rem; }
.left-out { padding-top: 1.5rem; border-top: 1px solid var(--rule); }
.left-out p { max-width: 72ch; margin: 0 0 0.75rem; }
.ended { padding-top: 15vh; }
.ended p { color: var(--dim); }

@media (max-width: 30rem) {
  .facts { display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem 1rem; }
  .facts div:first-child { grid-column: 1 / -1; }
  .timeline { padding: 0.75rem 0.625rem; gap: 0 0.625rem; }
  .rows li { gap: 0.5rem; }
  .bar, .wide { display: none; }
  .timeline g rect { stroke-width: 0.75; }
}
@media print { details { display: none; } }
`
