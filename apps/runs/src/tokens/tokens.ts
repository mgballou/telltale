// The design tokens, as a frozen TypeScript mirror.
//
// `tokens.css` beside this file declares the same names and values as CSS custom properties;
// test/tokens.test.ts holds the two equal. The type sheet route lists these, and Canvas code
// that cannot read CSS (RendererCore) reads them here.
//
// Where a range was allowed, the value picked is noted in the token's `note`.

export type TokenName = `--rx-${string}`

export interface Token {
  readonly name: TokenName
  readonly value: string
  /** What the token is for. */
  readonly usage: string
  /** Swatch label, for palette entries. */
  readonly label?: string
  /** Why this value, where there was a choice. */
  readonly note?: string
}

export interface TokenGroup {
  readonly id: string
  readonly title: string
  readonly tokens: readonly Token[]
}

function group(id: string, title: string, tokens: readonly Token[]): TokenGroup {
  return Object.freeze({ id, title, tokens: Object.freeze(tokens.map((t) => Object.freeze(t))) })
}

/** Surfaces, borders and text. */
export const SURFACES = group('surfaces', 'Surfaces, borders and text', [
  { name: '--rx-bg-bar', value: '#111318', usage: 'App window, top bar, sticky table headers, time strip' },
  { name: '--rx-bg-field', value: '#14171C', usage: 'Galaxy field and river canvas' },
  { name: '--rx-bg-panel', value: '#16191F', usage: 'Panels, drawer, rail, modal, tooltip, button, stat cell' },
  { name: '--rx-bg-hover', value: '#1F2530', usage: 'Selected or hovered row, active search option' },
  { name: '--rx-bg-input', value: '#111318', usage: 'Search trigger, label edit input, exclude input' },
  { name: '--rx-border', value: '#262A33', usage: '1px hairlines on panels, top bar, table rules, buttons' },
  { name: '--rx-border-strong', value: '#3A3F48', usage: 'Checkbox outline, label tab stroke, axis baseline, hover border' },
  { name: '--rx-fg', value: '#D4D8E0', usage: 'Primary text, headings, active tab, numbers' },
  { name: '--rx-fg-dim', value: '#868D9C', usage: 'Secondary labels, sources, timestamps, ticks, table headers', note: 'The first gray on this hue that reads at 4.5:1 on a hovered row, the lightest surface.' },
  { name: '--rx-fg-muted', value: '#4B5260', usage: 'Sub-agent lane stems, inactive axis ticks' },
  { name: '--rx-grid-line', value: 'rgba(255, 255, 255, 0.035)', usage: 'Faint 1px world grid on the galaxy field' },
  { name: '--rx-crosshair', value: 'rgba(255, 255, 255, 0.25)', usage: 'Edge crosshair ticks on the galaxy field' },
  { name: '--rx-hull-stroke', value: 'rgba(160, 168, 180, 0.28)', usage: 'Dashed project hull, [4, 5] dash' },
  { name: '--rx-dim-dot', value: '#3A3F48', usage: 'Filtered-out or non-matching dots' },
  { name: '--rx-focus-ring', value: '#FFFFFF', usage: 'Snap brackets, hovered or selected dot ring, keyboard focus' },
  { name: '--rx-backdrop', value: 'rgba(11, 13, 17, 0.72)', usage: 'Modal backdrop, no blur' },
])

/** Color on a galaxy dot means the run's primary model and nothing else. */
export const MODEL_PALETTE = group('model', 'Model palette', [
  { name: '--rx-model-opus', value: '#A78BFA', label: 'claude-opus', usage: 'Violet: claude-opus-*' },
  { name: '--rx-model-sonnet', value: '#38BDF8', label: 'claude-sonnet', usage: 'Sky: claude-sonnet-*' },
  { name: '--rx-model-haiku', value: '#34D399', label: 'claude-haiku', usage: 'Mint: claude-haiku-*' },
  { name: '--rx-model-luna', value: '#FBBF24', label: 'gpt-6-luna', usage: 'Amber: flagship Codex and GPT' },
  { name: '--rx-model-sol', value: '#FB7185', label: 'gpt-6.1-sol', usage: 'Coral: mini and secondary Codex and GPT' },
  {
    name: '--rx-model-other',
    value: '#9CA3AF',
    label: 'other',
    usage: 'Neutral gray: unmapped models, and Gemini until its swatches are picked',
    note: 'Gemini stays gray until it has swatches of its own.',
  },
])

/** Color on a river step dot or tool bar means the step's tool category and nothing else. */
export const TOOL_PALETTE = group('tool', 'Tool palette', [
  { name: '--rx-tool-read', value: '#60A5FA', label: 'Read', usage: 'Blue: Read, LS, Glob, Grep, read_file' },
  { name: '--rx-tool-command', value: '#FB923C', label: 'Command', usage: 'Orange: Bash, exec_command, shell' },
  { name: '--rx-tool-edit', value: '#4ADE80', label: 'Edit', usage: 'Green: Edit, Write, apply_patch' },
  { name: '--rx-tool-web', value: '#2DD4BF', label: 'Web', usage: 'Teal: WebSearch, WebFetch, web_search' },
  { name: '--rx-tool-agent', value: '#E879F9', label: 'Agent', usage: 'Magenta: only the single sub-agent spawn dot' },
  { name: '--rx-tool-other', value: '#9CA3AF', label: 'Other', usage: 'Neutral gray: MCP and other tools' },
])

/** Status and polarity. */
export const STATUS = group('status', 'Status and polarity', [
  { name: '--rx-wait', value: '#F87171', usage: 'River wait gap, "waited on you"' },
  { name: '--rx-good', value: '#4ADE80', usage: 'Compare: "waited on you" went down; diff + lines' },
  { name: '--rx-bad', value: '#F87171', usage: 'Compare: "waited on you" went up; diff - lines; FAIL; source error' },
  { name: '--rx-warn', value: '#FBBF24', usage: 'Source warning, such as malformed lines' },
  { name: '--rx-diff-add-bg', value: 'rgba(74, 222, 128, 0.12)', usage: 'Added line in a step diff' },
  { name: '--rx-diff-del-bg', value: 'rgba(248, 113, 113, 0.12)', usage: 'Removed line in a step diff' },
])

/** The two font stacks. */
export const FONTS = group('fonts', 'Font families', [
  {
    name: '--rx-font-sans',
    value: '"Inter", system-ui, -apple-system, sans-serif',
    usage: 'Headings: wordmark, record title, Sources, Compare, Storage',
  },
  {
    name: '--rx-font-mono',
    value: '"JetBrains Mono", ui-monospace, Menlo, monospace',
    usage: 'Data labels, ids, numbers, timestamps, buttons, table cells, axes, legends',
  },
])

export type FontRole = 'sans' | 'mono'

export interface TypeRole {
  /** The role name, such as `text-h1`. */
  readonly id: string
  readonly size: number
  readonly lineHeight: number
  readonly weight: number
  /** The family for the role; `both` where it allows either. */
  readonly family: FontRole | 'both'
  readonly usage: string
  readonly uppercase?: boolean
  readonly note?: string
}

/** The type scale. Numbers are px, line height is unitless. */
export const TYPE_SCALE: readonly TypeRole[] = Object.freeze(
  (
    [
      {
        id: 'text-hero-kpi',
        size: 28,
        lineHeight: 1.1,
        weight: 500,
        family: 'mono',
        usage: 'EST. $ hero in the legend rail and record header',
        note: 'Range 26–30px; 28px is the middle.',
      },
      {
        id: 'text-h1',
        size: 22,
        lineHeight: 1.25,
        weight: 600,
        family: 'sans',
        usage: 'Record title, Sources, Compare',
        note: 'Range 20–22px; 22px matches the Sources heading.',
      },
      {
        id: 'text-kpi',
        size: 18,
        lineHeight: 1.2,
        weight: 500,
        family: 'mono',
        usage: 'Stat cell primary value',
        note: 'Range 18–20px; 18px keeps it one step under the hero.',
      },
      { id: 'text-brand', size: 15, lineHeight: 1.2, weight: 600, family: 'sans', usage: 'Telltale wordmark' },
      {
        id: 'text-body',
        size: 13,
        lineHeight: 1.45,
        weight: 400,
        family: 'both',
        usage: 'Table titles, descriptions',
        note: 'Weight 400–500; 400 is the base, 500 for emphasis.',
      },
      {
        id: 'text-data',
        size: 12,
        lineHeight: 1.4,
        weight: 400,
        family: 'mono',
        usage: 'Rail rows, table cells, breadcrumbs, tooltips, step detail',
        note: 'Weight 400–500; 400 is the base, 500 for emphasis.',
      },
      {
        id: 'text-micro',
        size: 11,
        lineHeight: 1.3,
        weight: 500,
        family: 'mono',
        usage: 'Uppercase section headers, axis ticks, key hints, stat cell label',
        uppercase: true,
      },
    ] satisfies TypeRole[]
  ).map((r) => Object.freeze(r)),
)

function typeTokens(role: TypeRole): Token[] {
  const base = `--rx-${role.id}` as const
  return [
    { name: `${base}-size`, value: `${String(role.size)}px`, usage: `${role.id} size` },
    { name: `${base}-lh`, value: String(role.lineHeight), usage: `${role.id} line height` },
    { name: `${base}-weight`, value: String(role.weight), usage: `${role.id} weight` },
  ]
}

/** The type scale as custom properties: `--rx-text-<role>-size`, `-lh` and `-weight`. */
export const TYPE = group('type', 'Type scale', TYPE_SCALE.flatMap(typeTokens))

/** Spacing, layout, radius and borders. */
export const LAYOUT = group('layout', 'Spacing, layout, radius and borders', [
  { name: '--rx-topbar-h', value: '44px', usage: 'Top bar height on every screen' },
  { name: '--rx-rail-w', value: '220px', usage: 'Legend rail width on the Index' },
  { name: '--rx-timestrip-h', value: '56px', usage: 'Time strip canvas height' },
  { name: '--rx-drawer-w', value: '50%', usage: 'Project drawer split width' },
  { name: '--rx-space-xs', value: '4px', usage: 'Inline badge and dot gaps' },
  { name: '--rx-space-sm', value: '8px', usage: 'Row gaps, stat strip gap, panel inner padding' },
  {
    name: '--rx-space-md',
    value: '12px',
    usage: 'Panel padding, section spacing',
    note: 'Range 12–14px; rail and header padding use 14px directly.',
  },
  {
    name: '--rx-space-lg',
    value: '18px',
    usage: 'Page header padding: Sources, Compare, record header',
    note: 'Range 18–24px.',
  },
  { name: '--rx-radius-sm', value: '4px', usage: 'Key hint, badge, label tabs, small buttons' },
  { name: '--rx-radius-md', value: '6px', usage: 'Panels, modal, tooltip, stat cell, palette, inputs, button' },
  { name: '--rx-border-width', value: '1px', usage: 'Every hairline rule and outline' },
])

/** Motion and scale constants. */
export const MOTION = group('motion', 'Motion and scale', [
  { name: '--rx-snap-ms', value: '300ms', usage: 'Galaxy snap, easeInOutCubic' },
  {
    name: '--rx-snap-ease',
    value: 'cubic-bezier(0.65, 0, 0.35, 1)',
    usage: 'easeInOutCubic as a CSS curve, for DOM motion that follows the snap',
  },
  { name: '--rx-fade-ms', value: '180ms', usage: 'Source-filter dimming on the galaxy and time strip' },
  { name: '--rx-zoom-space', value: 'log', usage: 'Camera zoom interpolates in log space' },
  { name: '--rx-dot-zoom-exp', value: '0.55', usage: 'Dot radius grows as max(0.9, r * s^0.55 * 1.25)' },
  { name: '--rx-ring-zoom-min', value: '1.4', usage: 'Zoom before sub-agent rings draw' },
  { name: '--rx-snap-fit-mult', value: '2.5', usage: 'Snap target min(W, H) / (radius * 2.5)' },
  { name: '--rx-idle-break-px', value: '26px', usage: 'Width of each idle-gap zigzag on the river' },
  { name: '--rx-subagent-group-px', value: '4px', usage: 'Below this width the river groups sub-agents by hour' },
  { name: '--rx-motion-policy', value: 'triggered', usage: 'Nothing drifts, pulses or orbits on its own' },
])

export const TOKEN_GROUPS: readonly TokenGroup[] = Object.freeze([
  SURFACES,
  MODEL_PALETTE,
  TOOL_PALETTE,
  STATUS,
  FONTS,
  TYPE,
  LAYOUT,
  MOTION,
])

export const ALL_TOKENS: readonly Token[] = Object.freeze(TOKEN_GROUPS.flatMap((g) => g.tokens))

/** The value of a token by name. Throws on a name the tokens do not define. */
export function tokenValue(name: TokenName): string {
  const found = ALL_TOKENS.find((t) => t.name === name)
  if (found === undefined) throw new Error(`Unknown token ${name}`)
  return found.value
}
