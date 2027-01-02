/// <reference lib="dom" />
// `rail`: the legend rail and the run tooltip lead with est. $.
//
//   node scripts/app-check.mjs rail --timeout 120                   your logs, from the profile the last scan --cold left
//   node scripts/app-check.mjs rail --spec-dataset --timeout 300    the 1,070-run spec dataset, a first scan
//
// 1. Reads the rail as a person sees it (the est. $ figure, tokens, each MODEL row and its swatch,
//    each SOURCE row and its box), asks `getIndexView` for the same range through the readout on
//    `#/readouts`, and checks each figure against that reply, written by the same formatter. A
//    live log can add a run between the two reads, so it reads the rail again afterwards and
//    tries once more if the rail moved.
// 2. Saves a screenshot to look at.
// 3. Hovers a dot and times the tooltip from the pointer event, in animation frames. Checks its
//    two lines, then pans a dot to each corner of the field and hovers it there: the card must
//    stay inside the window and off the pointer. A wheel, Esc, F and a drag each hide it; it
//    looks every frame through Esc's and F's 300 ms eases, and Esc must land at 1.00×.
// 4. Searches the Index's text for `plan` and `%`.
//
// Your titles, project names and source labels are on screen; it prints figures, model families,
// counts and kinds, never a title, a project or a label.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, sleep, str } from '../app-check-m1/scan.ts'
import { costText, TOKENS_UNMEASURED, tokensText } from '../../apps/runs/src/lib/usage-format.ts'
import { SWATCH_TOKEN, modelSwatchOf } from '../../apps/runs/src/tokens/model-swatch.ts'
import { canvasBox, findDots, pickRange, prepare, screenNow, settled, shoot, until } from './index.ts'

const RANGE_LABELS: Readonly<Record<string, string>> = { '24h': '24 HOURS', '7d': '7 DAYS', '30d': '30 DAYS', all: 'ALL TIME' }
const RANGE_TABS: Readonly<Record<string, string>> = { '24h': '24h', '7d': '7d', '30d': '30d', all: 'All' }

interface RailRead {
  readonly header: string
  readonly cost: string
  readonly note: string | null
  readonly tokens: string
  readonly state: string
  readonly models: readonly { readonly name: string; readonly count: string; readonly swatch: string }[]
  readonly sources: readonly { readonly label: string; readonly count: string; readonly checked: boolean; readonly color: string }[]
  /** Every colored dot or swatch among the SOURCE rows; there should be none. */
  readonly sourceDots: number
  readonly sections: number
  readonly heroPx: number
}

function readRail(): RailRead {
  const rail = document.querySelector('[data-testid="index-rail"]')
  if (rail === null) throw new Error('No rail')
  const t = (id: string): string => rail.querySelector(`[data-testid="${id}"]`)?.textContent ?? ''
  const note = rail.querySelector('[data-testid="rail-cost-note"]')
  const hero = rail.querySelector('[data-testid="rail-cost"]')
  return {
    header: rail.querySelector('[data-testid="rail-usage"] h3')?.textContent ?? '',
    cost: t('rail-cost'),
    note: note === null ? null : (note.textContent ?? ''),
    tokens: t('rail-tokens'),
    state: rail.querySelector<HTMLElement>('[data-state]')?.dataset['state'] ?? '',
    models: [...rail.querySelectorAll('[data-testid="rail-model"]')].map((li) => ({
      name: li.querySelector('[data-slot="name"]')?.textContent ?? '',
      count: li.querySelector('[data-slot="count"]')?.textContent ?? '',
      swatch: getComputedStyle(li.querySelector('[data-slot="swatch"]') ?? li).backgroundColor,
    })),
    sources: [...rail.querySelectorAll('[data-testid="rail-source"]')].map((li) => ({
      label: li.querySelector('[data-slot="checkbox-label"]')?.textContent ?? '',
      count: li.querySelector('[data-slot="checkbox-count"]')?.textContent ?? '',
      checked: li.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true',
      color: getComputedStyle(li.querySelector('[data-slot="checkbox-label"]') ?? li).color,
    })),
    sourceDots: rail.querySelectorAll('[data-testid="rail-sources"] [data-slot="swatch"]').length,
    sections: rail.querySelectorAll('section').length,
    heroPx: hero === null ? 0 : parseFloat(getComputedStyle(hero).fontSize),
  }
}

/** The computed color of each CSS custom property, as `rgb(…)`, read through a probe element. */
function tokenColors(names: readonly string[]): Record<string, string> {
  const probe = document.createElement('span')
  document.body.append(probe)
  const out: Record<string, string> = {}
  for (const name of names) {
    probe.style.backgroundColor = `var(${name})`
    out[name] = getComputedStyle(probe).backgroundColor
  }
  probe.remove()
  return out
}

const sameRail = (a: RailRead, b: RailRead): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The readout's one reply for `range`, read from its `runs:index-reply` mark. */
async function readoutReply(ctx: CheckContext, range: string): Promise<Mark> {
  await openReadouts(ctx, 'index-readout')
  for (const [id, value] of Object.entries({ 'index-range': range, 'index-hidden': '', 'index-brush': '', 'index-zone': '', 'index-times': '1' })) await ctx.page.getByTestId(id).fill(value)
  const from = (await marksFrom(ctx, 'runs:index-reply', 0)).length
  await ctx.page.getByTestId('index-run').click()
  const reply = await until(ctx, 'readout reply', 30, async () => (await marksFrom(ctx, 'runs:index-reply', from)).find((m) => m.detail['cached'] !== true))
  if (reply.detail['ok'] !== true) throw new Error(`The readout's call failed (${str(isRecord(reply.detail['error']) ? reply.detail['error']['kind'] : '')})`)
  return reply
}

async function backToIndex(ctx: CheckContext): Promise<void> {
  await ctx.page.evaluate("window.location.hash = '#/'")
  await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: 10_000 })
  await settled(ctx, 60)
}

const parseCount = (s: string): number => Number(s.replace(/,/g, ''))

/** Compares the rail with the reply; returns what differs, by field name and position only. */
function differences(rail: RailRead, reply: Mark, range: string, colors: Readonly<Record<string, string>>): string[] {
  const d = reply.detail
  const out: string[] = []
  const cost = isRecord(d['costEstimate']) ? d['costEstimate'] : null
  if (cost === null) return ['the reply has no costEstimate']
  const families = Array.isArray(d['families']) ? d['families'].filter(isRecord) : []
  const groups = Array.isArray(d['groups']) ? d['groups'].filter(isRecord) : []
  const visibleRuns = num(d['visibleRuns'])
  // The rail reads its own empty state from the families; the reply's figures, by the one formatter.
  // The mark's detail is the reply's own CostEstimate, through JSON.
  const text = costText(cost as unknown as Parameters<typeof costText>[0])
  const empty = visibleRuns === 0
  const wantCost = empty ? '$0.00' : text.value
  const wantNote = empty || text.note === null ? null : `(${text.note})`
  const unmeasured = !empty && num(d['visibleTokens']) === 0 && cost['kind'] === 'unmeasured'
  const wantTokens = unmeasured ? TOKENS_UNMEASURED : tokensText(empty ? 0 : num(d['visibleTokens']))
  if (rail.header !== `EST. $ · ${RANGE_LABELS[range] ?? '?'}`) out.push(`header reads ${JSON.stringify(rail.header)}`)
  if (rail.cost !== wantCost) out.push(`est. $ ${rail.cost} vs reply ${wantCost}`)
  if (rail.note !== wantNote) out.push(`note ${String(rail.note)} vs reply ${String(wantNote)}`)
  if (rail.tokens !== wantTokens) out.push(`tokens ${rail.tokens} vs reply ${wantTokens}`)
  if (rail.models.length !== families.length) out.push(`${String(rail.models.length)} model rows vs ${String(families.length)} families`)
  families.forEach((f, i) => {
    const row = rail.models[i]
    const family = str(f['family'])
    if (row === undefined) return
    if (row.name !== family) out.push(`model row ${String(i + 1)} is ${row.name}, reply ${family}`)
    if (parseCount(row.count) !== num(f['runCount'])) out.push(`model row ${String(i + 1)} (${family}) counts ${row.count}, reply ${String(num(f['runCount']))}`)
    const token = SWATCH_TOKEN[modelSwatchOf(family)]
    if (row.swatch !== colors[token]) out.push(`model row ${String(i + 1)} (${family}) wears ${row.swatch}, ${token} is ${String(colors[token])}`)
  })
  if (rail.sources.length !== groups.length) out.push(`${String(rail.sources.length)} source rows vs ${String(groups.length)} labels`)
  groups.forEach((g, i) => {
    const row = rail.sources[i]
    if (row === undefined) return
    if (row.label !== str(g['label'])) out.push(`source row ${String(i + 1)} has another label`)
    if (parseCount(row.count) !== num(g['runCount'])) out.push(`source row ${String(i + 1)} counts ${row.count}, reply ${String(num(g['runCount']))}`)
    if (row.checked !== (g['enabled'] === true)) out.push(`source row ${String(i + 1)} box is ${row.checked ? 'checked' : 'unchecked'}`)
  })
  return out
}

async function matchRail(ctx: CheckContext, range: string): Promise<void> {
  await ctx.step(`range ${RANGE_TABS[range] ?? range}: the rail matches getIndexView`, async () => {
    const tokens = Object.values(SWATCH_TOKEN)
    const colors = await ctx.page.evaluate(tokenColors, tokens)
    let last: string[] = []
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const before = await ctx.page.evaluate(readRail)
      const reply = await readoutReply(ctx, range)
      await backToIndex(ctx)
      const after = await ctx.page.evaluate(readRail)
      if (!sameRail(before, after)) {
        last = ['the rail changed while the readout asked (a live log grew)']
        continue
      }
      last = differences(after, reply, range, colors)
      if (last.length > 0) continue
      ctx.info(`${range} est. $`, `${after.cost}${after.note === null ? '' : ` ${after.note}`} · ${after.tokens} · rail state ${after.state}`)
      ctx.info(`${range} reply`, `cost ${str(isRecord(reply.detail['costEstimate']) ? reply.detail['costEstimate']['kind'] : '')}, ${String(num(reply.detail['visibleRuns']))} visible runs, ${String(num(reply.detail['visibleTokens']))} tokens`)
      ctx.info(`${range} families`, after.models.map((m) => `${m.name} ${m.count} (${modelSwatchOf(m.name)})`).join(', ') || 'none')
      ctx.info(`${range} sources`, after.sources.map((s, i) => `#${String(i + 1)} ${s.count}${s.checked ? ' checked' : ' unchecked'}`).join(', ') || 'none')
      ctx.info(`${range} match`, `est. $, tokens, ${String(after.models.length)} families and their swatches, ${String(after.sources.length)} sources: equal to the reply${attempt > 1 ? ` (attempt ${String(attempt)})` : ''}`)
      return
    }
    throw new Error(last.join('; '))
  })
}

interface TipRead {
  readonly count: number
  readonly box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number } | null
  readonly line1: string
  readonly costFirst: boolean
  readonly costLineFits: boolean
  readonly costPx: number
  readonly parts: readonly string[]
  readonly partText: Readonly<Record<string, string>>
  readonly window: { readonly width: number; readonly height: number }
}

function readTip(): TipRead {
  const tips = document.querySelectorAll('[role="tooltip"]')
  const tip = tips[0]
  const win = { width: window.innerWidth, height: window.innerHeight }
  if (tip === undefined) return { count: 0, box: null, line1: '', costFirst: false, costLineFits: false, costPx: 0, parts: [], partText: {}, window: win }
  const r = tip.getBoundingClientRect()
  const line1 = tip.querySelector<HTMLElement>('[data-slot="tooltip-line-1"]')
  const cost = tip.querySelector('[data-slot="tooltip-cost"]')
  const tokens = tip.querySelector('[data-slot="tooltip-tokens"]')
  const parts = [...tip.querySelectorAll<HTMLElement>('[data-part]')]
  const keep = ['model', 'date', 'wall', 'sub-agents']
  return {
    count: tips.length,
    box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    line1: line1?.textContent ?? '',
    costLineFits: line1 !== null && line1.scrollWidth <= line1.clientWidth,
    costFirst: cost !== null && tokens !== null && (cost.compareDocumentPosition(tokens) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    costPx: cost === null ? 0 : parseFloat(getComputedStyle(cost).fontSize),
    parts: parts.map((p) => p.dataset['part'] ?? ''),
    // Only the parts that are not your words: the model, date, wall time and sub-agents.
    partText: Object.fromEntries(parts.filter((p) => keep.includes(p.dataset['part'] ?? '')).map((p) => [p.dataset['part'] ?? '', p.textContent ?? ''])),
    window: win,
  }
}

const LINE_1 = /^Est\. (?:— \(.+\)|(?:\$[\d,]+\.\d{2,3}|<\$0\.001)(?:\+ \(\d+ unpriced\))?) (?:[\d.]+[KMB]? tok|tokens unmeasured)$/
const PARTS = ['title', 'project', 'model', 'date', 'wall', 'sub-agents', 'source']

function checkTip(tip: TipRead): string[] {
  const out: string[] = []
  if (tip.count !== 1) return [`${String(tip.count)} tooltips`]
  if (!LINE_1.test(tip.line1)) out.push(`line 1 does not read est. $ then tokens (${tip.line1.replace(/[^$\d.,+()KMB —<]/g, '·')})`)
  if (!tip.costLineFits) out.push('the cost and tokens overflow the card')
  if (!tip.costFirst) out.push('tokens come before est. $')
  if (Math.abs(tip.costPx - 14) > 0.5) out.push(`est. $ is ${String(tip.costPx)} px, not 14`)
  if (tip.parts.join(',') !== PARTS.join(',')) out.push(`line 2 parts are ${tip.parts.join(', ')}`)
  const p = tip.partText
  if (!/^[A-Z][a-z]{2} \d{1,2}$/.test(p['date'] ?? '')) out.push(`date reads ${String(p['date'])}`)
  if (!/^(\d+h \d{2}m|\d+m|\d+s)$/.test(p['wall'] ?? '')) out.push(`wall reads ${String(p['wall'])}`)
  if (!/^\d+ sub-agents?$/.test(p['sub-agents'] ?? '')) out.push(`sub-agents reads ${String(p['sub-agents'])}`)
  if ((p['model'] ?? '') === '') out.push('no model')
  return out
}

function insideWindow(tip: TipRead, pointer: { x: number; y: number }): string[] {
  const b = tip.box
  if (b === null) return ['no tooltip']
  const out: string[] = []
  if (b.left < 0 || b.top < 0 || b.right > tip.window.width || b.bottom > tip.window.height) {
    out.push(`card at ${b.left.toFixed(0)},${b.top.toFixed(0)} to ${b.right.toFixed(0)},${b.bottom.toFixed(0)} leaves the ${String(tip.window.width)}×${String(tip.window.height)} window`)
  }
  if (pointer.x >= b.left && pointer.x <= b.right && pointer.y >= b.top && pointer.y <= b.bottom) out.push('card covers the pointer')
  return out
}

/** Arms a probe that counts animation frames from the next pointermove until a tooltip is in the DOM. */
function armProbe(): void {
  const w = window as unknown as { __tipProbe?: { frames: number | null; ms: number | null } }
  w.__tipProbe = { frames: null, ms: null }
  window.addEventListener(
    'pointermove',
    () => {
      const t0 = performance.now()
      let n = 0
      const tick = (): void => {
        n += 1
        if (document.querySelector('[role="tooltip"]') !== null) w.__tipProbe = { frames: n, ms: performance.now() - t0 }
        else if (n < 60) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    },
    { capture: true, once: true },
  )
}

const probeResult = (): { frames: number | null; ms: number | null } =>
  (window as unknown as { __tipProbe?: { frames: number | null; ms: number | null } }).__tipProbe ?? { frames: null, ms: null }

async function tooltips(ctx: CheckContext): Promise<number> {
  return ctx.page.evaluate(() => document.querySelectorAll('[role="tooltip"]').length)
}

async function hoverChecks(ctx: CheckContext, spec: boolean): Promise<void> {
  const box = await canvasBox(ctx)
  await ctx.page.mouse.move(box.left + 4, box.top + box.height / 2)
  await sleep(300)
  await shoot(ctx, box, 'rail-full')
  const dots = await ctx.page.evaluate(findDots, 'rail-full')
  const lone = dots.lone
  if (lone === null) throw new Error('No lone colored dot on the canvas')

  await ctx.step('hovering a dot shows the run tooltip within one frame, est. $ first', async () => {
    if ((await tooltips(ctx)) !== 0) throw new Error('A tooltip shows with the pointer parked')
    await ctx.page.evaluate(armProbe)
    const at = { x: box.left + lone.x, y: box.top + lone.y }
    await ctx.page.mouse.move(at.x, at.y)
    const probe = await until(ctx, 'tooltip', 5, async () => {
      const p = await ctx.page.evaluate(probeResult)
      return p.frames === null ? undefined : p
    })
    const s = await screenNow(ctx)
    if (s.state?.hovered === null || s.state?.hovered === undefined) throw new Error('The field hovers no run')
    const tip = await ctx.page.evaluate(readTip)
    const wrong = [...checkTip(tip), ...insideWindow(tip, at)]
    if (wrong.length > 0) throw new Error(wrong.join('; '))
    if ((probe.frames ?? 99) > 1) throw new Error(`The tooltip came ${String(probe.frames)} frames after the pointer event`)
    ctx.info('tooltip', `in the DOM at the first animation frame after the pointer event (${(probe.ms ?? 0).toFixed(1)} ms); 1 card`)
    ctx.info('line 1', `${tip.line1.replace(/ [\d.]+[KMB]? tok$/, '')} · then ${tip.line1.match(/[\d.]+[KMB]? tok$/)?.[0] ?? '?'}; est. $ at ${String(tip.costPx)} px`)
    ctx.info('line 2', `${tip.parts.join(' · ')}: model ${tip.partText['model'] ?? ''}, ${tip.partText['date'] ?? ''}, ${tip.partText['wall'] ?? ''}, ${tip.partText['sub-agents'] ?? ''}`)
    await ctx.screenshot(spec ? 'rail-spec-tooltip' : 'rail-tooltip')
  })

  await ctx.step('a wheel, Esc and F hide the tooltip, through the whole ease; the next move brings it back', async () => {
    const at = { x: box.left + lone.x, y: box.top + lone.y }
    /** Counts cards in every frame the Index shows for `ms` from the key's keydown: the most seen at once, and how many frames looked. */
    const watchKey = async (name: string, ms: number): Promise<{ readonly most: number; readonly frames: number }> => {
      await ctx.page.evaluate((wait) => {
        const w = window as unknown as { __tipWatch?: { most: number; frames: number } }
        const seen = { most: 0, frames: 0 }
        w.__tipWatch = seen
        window.addEventListener(
          'keydown',
          () => {
            const t0 = performance.now()
            const tick = (): void => {
              if (document.querySelector('[data-testid="screen-index"]') !== null) {
                seen.frames += 1
                seen.most = Math.max(seen.most, document.querySelectorAll('[role="tooltip"]').length)
              }
              if (performance.now() - t0 < wait) requestAnimationFrame(tick)
            }
            requestAnimationFrame(tick)
          },
          { capture: true, once: true },
        )
      }, ms)
      await ctx.page.keyboard.press(name)
      await sleep(ms + 100)
      return ctx.page.evaluate(() => (window as unknown as { __tipWatch?: { most: number; frames: number } }).__tipWatch ?? { most: -1, frames: 0 })
    }
    /** After a hide: a 1 px move shows the card again if the field still hovers a run there. */
    const comesBack = async (what: string, dx: number): Promise<string> => {
      await ctx.page.mouse.move(at.x + dx, at.y)
      await sleep(150)
      const hovered = (await screenNow(ctx)).state?.hovered ?? null
      const cards = await tooltips(ctx)
      if (hovered !== null && cards !== 1) throw new Error(`After ${what}, a move over a hovered run showed ${String(cards)} cards`)
      if (hovered === null && cards !== 0) throw new Error(`After ${what}, a move over no run showed ${String(cards)} cards`)
      return hovered === null ? 'no run under the pointer, 0 cards' : '1 card'
    }
    // The wheel zooms about the pointer, so the hovered dot stays under it.
    await ctx.page.mouse.wheel(0, -40)
    await sleep(120)
    if ((await tooltips(ctx)) !== 0) throw new Error('The tooltip stayed through a wheel zoom')
    const afterWheel = await comesBack('a wheel', 1)
    if ((await tooltips(ctx)) !== 1) throw new Error('No card to hide before Esc')
    const zoomBefore = (await screenNow(ctx)).state?.zoom ?? 0
    // Esc flies the camera back to the full view over 300 ms; no card may show on the way.
    const esc = await watchKey('Escape', 450)
    if (esc.most !== 0) throw new Error(`During Esc's ease, ${String(esc.most)} cards showed`)
    const zoomAfter = (await screenNow(ctx)).state?.zoom ?? 0
    if (Math.abs(zoomAfter - 1) > 0.005) throw new Error(`Esc left the field at zoom ${zoomAfter.toFixed(2)}x, not the full view`)
    const afterEsc = await comesBack('Esc', 0)
    // F opens the project nearest the center; it hides the Index's card on the way there.
    if ((await tooltips(ctx)) !== 1) throw new Error('No card to hide before F')
    const f = await watchKey('f', 450)
    if (f.most !== 0) throw new Error(`During F's ease, ${String(f.most)} cards showed`)
    await ctx.page.getByTestId('screen-project').waitFor({ timeout: 10_000 })
    ctx.info(
      'hide',
      `wheel: 0 cards, then a move: ${afterWheel}; Esc (zoom ${zoomBefore.toFixed(2)}x → ${zoomAfter.toFixed(2)}x): 0 cards in ${String(esc.frames)} frames, then a move: ${afterEsc}; F: 0 cards in ${String(f.frames)} Index frames, and the project opened`,
    )
    await ctx.page.keyboard.press('Escape')
    await ctx.page.getByTestId('screen-index').waitFor({ timeout: 10_000 })
    await settled(ctx, ctx.timeoutSeconds)
    await ctx.page.mouse.move(box.left + 4, box.top + box.height / 2)
    await sleep(300)
  })

  await ctx.step('the tooltip stays inside the window with its dot at each corner of the field', async () => {
    const corners = [
      ['top-left', box.left + 12, box.top + 12],
      ['top-right', box.left + box.width - 12, box.top + 12],
      ['bottom-right', box.left + box.width - 12, box.top + box.height - 12],
      ['bottom-left', box.left + 12, box.top + box.height - 12],
    ] as const
    const seen: string[] = []
    for (const [name, tx, ty] of corners) {
      await ctx.page.mouse.move(box.left + 4, box.top + box.height / 2)
      await sleep(250)
      await shoot(ctx, box, `rail-${name}`)
      const found = await ctx.page.evaluate(findDots, `rail-${name}`)
      if (found.lone === null) throw new Error(`No dot to move to the ${name}`)
      const from = { x: box.left + found.lone.x, y: box.top + found.lone.y }
      // Drag the field so that dot lands at the corner; a drag hides the card on the way.
      await ctx.page.mouse.move(from.x, from.y)
      await ctx.page.mouse.down()
      await ctx.page.mouse.move((from.x + tx) / 2, (from.y + ty) / 2, { steps: 4 })
      const mid = await tooltips(ctx)
      await ctx.page.mouse.move(tx, ty, { steps: 4 })
      await ctx.page.mouse.up()
      await ctx.page.mouse.move(tx + 1, ty)
      const tip = await until(ctx, `a tooltip at the ${name}`, 5, async () => {
        const t = await ctx.page.evaluate(readTip)
        return t.count === 1 ? t : undefined
      })
      const wrong = [...checkTip(tip), ...insideWindow(tip, { x: tx + 1, y: ty })]
      if (mid !== 0) wrong.push(`${String(mid)} cards showed mid-drag`)
      if (wrong.length > 0) throw new Error(`${name}: ${wrong.join('; ')}`)
      const b = tip.box
      if (b !== null) seen.push(`${name}: card ${b.left.toFixed(0)},${b.top.toFixed(0)}–${b.right.toFixed(0)},${b.bottom.toFixed(0)} in ${String(tip.window.width)}×${String(tip.window.height)}`)
      await ctx.screenshot(`${spec ? 'rail-spec' : 'rail'}-edge-${name}`)
      // Drag the field back by the same amount, so the next corner starts from the same view.
      await ctx.page.mouse.move(tx, ty)
      await ctx.page.mouse.down()
      await ctx.page.mouse.move(from.x, from.y, { steps: 4 })
      await ctx.page.mouse.up()
      await sleep(200)
    }
    ctx.info('edges', seen.join('; '))
    ctx.info('drag', '0 cards mid-drag at each corner')
  })
}

async function noPlanText(ctx: CheckContext): Promise<void> {
  await ctx.step('no text on the Index matches plan or %', async () => {
    const box = await canvasBox(ctx)
    await ctx.page.mouse.move(box.left + 4, box.top + box.height / 2)
    await sleep(300)
    const hits = await ctx.page.evaluate(() => {
      const found: string[] = []
      const bad = /plan|%/i
      const screen = document.querySelector('[data-testid="app-shell"]') ?? document.body
      // Text nodes, each named by the nearest test id or slot, never by its text.
      const walker = document.createTreeWalker(screen, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      let texts = 0
      while (node !== null) {
        texts += 1
        if (bad.test(node.textContent ?? '')) {
          const el = node.parentElement
          found.push(el?.closest('[data-testid]')?.getAttribute('data-testid') ?? el?.tagName ?? '?')
        }
        node = walker.nextNode()
      }
      for (const el of screen.querySelectorAll('[aria-label], [title], [placeholder]')) {
        for (const a of ['aria-label', 'title', 'placeholder']) if (bad.test(el.getAttribute(a) ?? '')) found.push(`${a} on ${el.getAttribute('data-testid') ?? el.tagName}`)
      }
      return { found, texts }
    })
    if (hits.found.length > 0) throw new Error(`plan or % in: ${hits.found.join(', ')}`)
    ctx.info('plan or %', `none in ${String(hits.texts)} text nodes and every aria-label, title and placeholder on the Index`)
  })
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info('data', spec ? "the 1,070-run spec dataset, a first scan" : 'your logs, from the profile the last scan --cold left')

  await ctx.step('the app opens on the Index and the field settles', async () => {
    await ctx.page.waitForLoadState('load')
    await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: ctx.timeoutSeconds * 1000 })
    const s = await settled(ctx, ctx.timeoutSeconds)
    ctx.info('field', `${String(s.state?.galaxies ?? 0)} projects, ${String(s.state?.dots ?? 0)} dots`)
    const rail = await ctx.page.evaluate(readRail)
    if (rail.sections !== 4) throw new Error(`The rail has ${String(rail.sections)} sections`)
    if (Math.abs(rail.heroPx - 26) > 0.5) throw new Error(`est. $ is ${String(rail.heroPx)} px, not 26`)
    if (rail.sourceDots !== 0) throw new Error(`${String(rail.sourceDots)} colored dots among the sources`)
    ctx.info('rail', `4 sections; est. $ at ${String(rail.heroPx)} px; ${String(rail.models.length)} model rows; ${String(rail.sources.length)} source rows with no colored dots`)
  })

  // The spec dataset's runs fall between Oct 23 and Nov 21 2026: All holds every one.
  const ranges = spec ? ['all', '30d'] : ['30d', 'all']
  for (const [i, range] of ranges.entries()) {
    if (i > 0 || spec) {
      await pickRange(ctx, RANGE_TABS[range] ?? range)
      await sleep(300)
      await settled(ctx, 60)
    }
    await matchRail(ctx, range)
  }
  if (spec) {
    await pickRange(ctx, 'All')
    await sleep(300)
    await settled(ctx, 60)
  }

  await ctx.step('screenshot of the rail', async () => {
    const box = await canvasBox(ctx)
    await ctx.page.mouse.move(box.left + 4, box.top + box.height / 2)
    await sleep(300)
    await ctx.screenshot(spec ? 'rail-spec' : 'rail')
  })

  await hoverChecks(ctx, spec)
  await noPlanText(ctx)
}

export default defineCheck({
  description: 'The rail and the run tooltip lead with est. $: the rail matches getIndexView, the tooltip shows within a frame and stays inside the window, and no plan or % shows. --spec-dataset for the 1,070-run corpus.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
