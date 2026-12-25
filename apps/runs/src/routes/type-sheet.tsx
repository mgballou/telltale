// The type sheet: every token at real size on graphite.
//
// It renders from tokens.ts alone, with no hooks or browser calls, so
// it can also render to static markup.
// Its styles are plain CSS on the tokens (type-sheet.css), not Tailwind classes, for the same reason.
// The sample rows are fictional.

import type { ReactNode } from 'react'

import { APP_NAME } from '../app-name'
import { hexToOklch, hueGap, isAchromatic } from '../tokens/color'
import {
  FONTS,
  MODEL_PALETTE,
  STATUS,
  SURFACES,
  TOKEN_GROUPS,
  TOOL_PALETTE,
  TYPE_SCALE,
  type Token,
  type TypeRole,
} from '../tokens/tokens'
import './type-sheet.css'

export const TYPE_SHEET_ROUTE = '#/type-sheet'

const HEX = /^#[0-9a-f]{6}$/i

function isHex(value: string): boolean {
  return HEX.test(value)
}

function hueLabel(value: string): string {
  if (!isHex(value)) return ''
  const c = hexToOklch(value)
  return isAchromatic(c) ? 'neutral' : `h ${c.h.toFixed(0)}°`
}

interface ClosestPair {
  readonly model: Token
  readonly tool: Token
  readonly gap: number
}

/** The model and tool swatches whose OKLCH hues sit closest, ignoring neutral grays. */
export function closestPalettePair(): ClosestPair | null {
  let best: ClosestPair | null = null
  for (const model of MODEL_PALETTE.tokens) {
    const m = hexToOklch(model.value)
    if (isAchromatic(m)) continue
    for (const tool of TOOL_PALETTE.tokens) {
      const t = hexToOklch(tool.value)
      if (isAchromatic(t)) continue
      const gap = hueGap(m.h, t.h)
      if (best === null || gap < best.gap) best = { model, tool, gap }
    }
  }
  return best
}

function Section(props: { id: string; title: string; note?: string | undefined; children: ReactNode }) {
  return (
    <section className="ts-section" id={`ts-${props.id}`} data-testid={`ts-section-${props.id}`}>
      <h2 className="ts-micro ts-section-title">{props.title}</h2>
      {props.note !== undefined ? <p className="ts-note">{props.note}</p> : null}
      {props.children}
    </section>
  )
}

function PaletteRows(props: { tokens: readonly Token[]; testId: string }) {
  return (
    <ul className="ts-palette" data-testid={props.testId}>
      {props.tokens.map((t) => (
        <li key={t.name} className="ts-palette-row">
          <span className="ts-dot" style={{ background: `var(${t.name})` }} aria-hidden="true" />
          <span className="ts-palette-label">{t.label}</span>
          <span className="ts-dim ts-num">{t.value}</span>
          <span className="ts-dim ts-num ts-right">{hueLabel(t.value)}</span>
          <span className="ts-faint ts-palette-name">{t.name}</span>
        </li>
      ))}
    </ul>
  )
}

function Swatches(props: { tokens: readonly Token[] }) {
  return (
    <ul className="ts-swatches">
      {props.tokens.map((t) => (
        <li key={t.name} className="ts-swatch">
          <span className="ts-chip" style={{ background: `var(${t.name})` }} aria-hidden="true" />
          <span className="ts-swatch-name">{t.name.replace('--rx-', '')}</span>
          <span className="ts-dim ts-num">{t.value}</span>
        </li>
      ))}
    </ul>
  )
}

const SAMPLES: Readonly<Record<string, string>> = {
  'text-hero-kpi': 'est. $1,284.60',
  'text-h1': 'Sources',
  'text-kpi': '4.1M tok',
  'text-brand': APP_NAME,
  'text-body': `${APP_NAME} reads session logs where they live.`,
  'text-data': 'Oct 23 – Nov 21 · 1,140 files · 2.4 GB',
  'text-micro': 'Model · Source · By tool',
}

function TypeSample(props: { role: TypeRole; family: 'sans' | 'mono' }) {
  const { role, family } = props
  const native = role.family === 'both' || role.family === family
  return (
    <div
      className={`ts-sample ts-num${native ? '' : ' ts-sample-alt'}`}
      style={{
        fontFamily: `var(--rx-font-${family})`,
        fontSize: `var(--rx-${role.id}-size)`,
        lineHeight: `var(--rx-${role.id}-lh)`,
        fontWeight: `var(--rx-${role.id}-weight)`,
        textTransform: role.uppercase === true ? 'uppercase' : undefined,
        letterSpacing: role.uppercase === true ? '0.04em' : undefined,
      }}
      data-testid={`ts-sample-${role.id}-${family}`}
    >
      {SAMPLES[role.id] ?? role.id}
    </div>
  )
}

function TypeScale() {
  return (
    <div className="ts-panel ts-type">
      <div className="ts-type-head ts-micro ts-dim">
        <span>role</span>
        <span>Inter</span>
        <span>JetBrains Mono</span>
      </div>
      {TYPE_SCALE.map((role) => (
        <div key={role.id} className="ts-type-row">
          <div className="ts-type-meta">
            <div className="ts-data">{role.id}</div>
            <div className="ts-dim ts-data ts-num">
              {role.size}px / {role.lineHeight} / {role.weight}
            </div>
            <div className="ts-faint ts-data">{role.family === 'both' ? 'sans or mono' : role.family}</div>
          </div>
          <TypeSample role={role} family="sans" />
          <TypeSample role={role} family="mono" />
        </div>
      ))}
      <p className="ts-note">
        The face each role uses is at full strength; the other face is dimmed for comparison.
      </p>
    </div>
  )
}

interface SourceRow {
  readonly label: string
  readonly runner: string
  readonly path: string
  readonly files: string
  readonly size: string
  readonly range: string
  readonly scanned: string
  readonly status: string
  readonly warn?: boolean
}

// Four fictional sources.
const SOURCE_ROWS: readonly SourceRow[] = [
  { label: 'dana-mbp', runner: 'Claude Code', path: '~/.claude/projects', files: '1,140', size: '2.4 GB', range: 'Oct 23 – Nov 21', scanned: '2 min ago', status: 'ok' },
  { label: 'dana-mbp', runner: 'Codex', path: '~/.codex/sessions', files: '760', size: '1.6 GB', range: 'Oct 23 – Nov 21', scanned: '2 min ago', status: 'ok' },
  { label: 'ci-vm-02', runner: 'Claude Code', path: '/mnt/ci-vm-02/.claude/projects', files: '702', size: '610 MB', range: 'Oct 23 – Nov 21', scanned: '1 h ago', status: '7 malformed lines', warn: true },
  { label: 'team-export', runner: 'mixed', path: '~/Drive/agent-logs/team', files: '590', size: '480 MB', range: 'Oct 23 – Nov 18', scanned: 'yesterday', status: 'ok' },
  { label: 'raj-desktop', runner: 'Codex', path: '/Volumes/raj/.codex/sessions', files: '204', size: '170 MB', range: 'Oct 30 – Nov 20', scanned: '3 h ago', status: 'ok' },
]

function DenseTable() {
  return (
    <div className="ts-panel ts-table-wrap">
      <table className="ts-table" data-testid="ts-dense-table">
        <thead>
          <tr>
            <th>label</th>
            <th>runner</th>
            <th>path</th>
            <th className="ts-right">files</th>
            <th className="ts-right">size</th>
            <th>range</th>
            <th>last scan</th>
            <th>status</th>
          </tr>
        </thead>
        <tbody>
          {SOURCE_ROWS.map((r, i) => (
            <tr key={`${r.label}-${r.runner}`} className={i === 1 ? 'ts-row-hover' : undefined}>
              <td>{r.label}</td>
              <td>{r.runner}</td>
              <td>{r.path}</td>
              <td className="ts-right">{r.files}</td>
              <td className="ts-right">{r.size}</td>
              <td>{r.range}</td>
              <td className="ts-dim">{r.scanned}</td>
              <td className={r.warn === true ? 'ts-warn' : 'ts-dim'}>{r.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Fictional counts, in the order the rail lists them.
const RAIL_MODELS: readonly (readonly [string, string, number])[] = [
  ['--rx-model-opus', 'claude-opus', 386],
  ['--rx-model-luna', 'gpt-6-luna', 301],
  ['--rx-model-sonnet', 'claude-sonnet', 228],
  ['--rx-model-sol', 'gpt-6.1-sol', 99],
  ['--rx-model-haiku', 'claude-haiku', 56],
]
const RAIL_SOURCES: readonly (readonly [string, number])[] = [
  ['dana-mbp', 402],
  ['ci-vm-02', 318],
  ['team-export', 261],
  ['raj-desktop', 89],
]

function Labels() {
  return (
    <div className="ts-panel ts-labels" data-testid="ts-labels">
      <div className="ts-micro">Model</div>
      <ul className="ts-rail">
        {RAIL_MODELS.map(([token, name, count]) => (
          <li key={name}>
            <span className="ts-dot" style={{ background: `var(${token})` }} aria-hidden="true" />
            <span>{name}</span>
            <span className="ts-num ts-right">{count}</span>
          </li>
        ))}
      </ul>
      <div className="ts-rule" />
      <div className="ts-micro">Source</div>
      <ul className="ts-rail">
        {RAIL_SOURCES.map(([name, count]) => (
          <li key={name}>
            <span className="ts-box" aria-hidden="true" />
            <span className="ts-dim">{name}</span>
            <span className="ts-dim ts-num ts-right">{count}</span>
          </li>
        ))}
      </ul>
      <div className="ts-rule" />
      <div className="ts-micro">Est. $</div>
      <div className="ts-hero ts-num">$1,284.60</div>
      <div className="ts-dim ts-data ts-num">est. · 412.6M tok · 1,070 runs</div>
    </div>
  )
}

function TokenTable() {
  return (
    <div className="ts-panel ts-table-wrap">
      <table className="ts-table ts-token-table" data-testid="ts-token-table">
        <thead>
          <tr>
            <th>token</th>
            <th aria-label="swatch" />
            <th>value</th>
            <th>use</th>
          </tr>
        </thead>
        {TOKEN_GROUPS.map((g) => (
          <tbody key={g.id}>
            <tr className="ts-group-row">
              <td colSpan={4} className="ts-micro ts-dim">
                {g.title}
              </td>
            </tr>
            {g.tokens.map((t) => (
              <tr key={t.name} data-token={t.name}>
                <td>{t.name}</td>
                <td>
                  {g.id === 'surfaces' || g.id === 'model' || g.id === 'tool' || g.id === 'status' ? (
                    <span className="ts-chip ts-chip-sm" style={{ background: `var(${t.name})` }} aria-hidden="true" />
                  ) : null}
                </td>
                <td className="ts-num" data-token-value={t.value}>
                  {t.value}
                </td>
                <td className="ts-dim">
                  {t.usage}
                  {t.note !== undefined ? <span className="ts-faint"> · {t.note}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  )
}

export function TypeSheet() {
  const closest = closestPalettePair()
  const neutrals = SURFACES.tokens.filter((t) => isHex(t.value))
  const overlays = SURFACES.tokens.filter((t) => !isHex(t.value))
  return (
    <div className="ts-sheet" data-testid="type-sheet">
      <header className="ts-header">
        <h1 className="ts-h1">Type sheet</h1>
        <p className="ts-body ts-dim">
          Every design token at real size: {TOKEN_GROUPS.reduce((n, g) => n + g.tokens.length, 0)} custom properties,
          Inter and JetBrains Mono bundled, 1px hairlines, no shadows.
        </p>
      </header>

      <Section
        id="palettes"
        title="Palettes"
        note={
          closest === null
            ? undefined
            : `Model and tool hues never coincide. Closest pair: ${closest.model.label ?? ''} and ${closest.tool.label ?? ''}, ${closest.gap.toFixed(1)}° apart in OKLCH hue. Gray means unmapped in both and carries no hue.`
        }
      >
        <div className="ts-grid-3">
          <div className="ts-panel">
            <div className="ts-micro">Model</div>
            <PaletteRows tokens={MODEL_PALETTE.tokens} testId="ts-model-palette" />
          </div>
          <div className="ts-panel">
            <div className="ts-micro">Tool</div>
            <PaletteRows tokens={TOOL_PALETTE.tokens} testId="ts-tool-palette" />
          </div>
          <div className="ts-panel">
            <div className="ts-micro">Status</div>
            <Swatches tokens={STATUS.tokens} />
          </div>
        </div>
      </Section>

      <Section id="neutrals" title="Neutrals">
        <div className="ts-panel">
          <Swatches tokens={neutrals} />
          <div className="ts-rule" />
          <Swatches tokens={overlays} />
        </div>
      </Section>

      <Section id="type" title="Type scale" note={FONTS.tokens.map((t) => t.value).join('   ·   ')}>
        <TypeScale />
      </Section>

      <Section id="graphite" title="Dense table and labels on graphite">
        <div className="ts-graphite">
          <Labels />
          <DenseTable />
        </div>
      </Section>

      <Section id="tokens" title="All tokens">
        <TokenTable />
      </Section>
    </div>
  )
}
