// The canvas bench: RendererCore drawing 1,070 or 10,000 generated dots in the real
// webview, for `node scripts/app-check.mjs canvas-bench`. It is for checks, not users: nothing in
// the top bar links here. The field lives in BenchScene, outside React;
// this component mounts it from an effect and hears only the hovered dot, the field's resting
// state (written straight to a data attribute, not React state) and a finished bench.
//
// Two extra controls: one collapses the field to 0 x 0 and back, and one shows
// a second field that mounted inside a hidden box, so its first size arrives after layout.

import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/primitives/button'

import { BENCH_RUN_COUNTS, BENCH_TEST_IDS } from './canvas-bench-ids'
import type { BenchResult, BenchRunCount, BenchState } from './canvas-bench-ids'
import { BenchScene } from './canvas-bench-scene'

export { CANVAS_BENCH_ROUTE } from './canvas-bench-ids'

function writeState(el: HTMLElement | null, state: BenchState): void {
  if (el === null) return
  el.dataset['state'] = JSON.stringify(state)
  el.textContent =
    `${state.runs.toLocaleString('en-US')} runs · ${String(state.width)}×${String(state.height)} @${String(state.dpr)}x · ` +
    `zoom ${state.camera.s.toFixed(3)} · ${String(state.frames)} frames`
}

export function CanvasBench() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<BenchScene | null>(null)
  const zeroCanvasRef = useRef<HTMLCanvasElement>(null)
  const zeroStateRef = useRef<HTMLDivElement>(null)
  const [runs, setRuns] = useState<BenchRunCount>(1070)
  const [hovered, setHovered] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<BenchResult | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [zeroShown, setZeroShown] = useState(false)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const scene = new BenchScene(canvas, {
      runs,
      interactive: true,
      onHover: setHovered,
      onState: (state) => {
        writeState(stateRef.current, state)
      },
    })
    sceneRef.current = scene
    return () => {
      sceneRef.current = null
      scene.destroy()
    }
  }, [runs])

  useEffect(() => {
    const canvas = zeroCanvasRef.current
    if (canvas === null) return
    const scene = new BenchScene(canvas, {
      runs: 1070,
      interactive: false,
      onState: (state) => {
        writeState(zeroStateRef.current, state)
      },
    })
    // Ask for the full view before the box has a size: there is no fit yet, and nothing may go NaN.
    scene.fitAll()
    return () => {
      scene.destroy()
    }
  }, [])

  const runBench = (): void => {
    const scene = sceneRef.current
    if (scene === null || scene.running) return
    setRunning(true)
    setResult(null)
    void scene.runBench().then(
      (done) => {
        setResult(done)
        setRunning(false)
      },
      () => {
        setRunning(false)
      },
    )
  }

  return (
    <div className="flex h-full flex-col bg-rx-bar" data-testid={BENCH_TEST_IDS.root}>
      <div className="flex items-center gap-[var(--rx-space-sm)] border-b border-rx-border px-[var(--rx-space-md)] py-[var(--rx-space-sm)] font-mono text-micro text-rx-dim">
        <span className="text-rx-fg">Canvas bench</span>
        {BENCH_RUN_COUNTS.map((count) => (
          <span key={count} data-testid={BENCH_TEST_IDS.runs(count)}>
            <Button
              size="sm"
              active={runs === count}
              disabled={running}
              onClick={() => {
                setResult(null)
                setRuns(count)
              }}
            >
              {count.toLocaleString('en-US')} runs
            </Button>
          </span>
        ))}
        <span data-testid={BENCH_TEST_IDS.run}>
          <Button size="sm" loading={running} onClick={runBench}>
            Run bench
          </Button>
        </span>
        <span data-testid={BENCH_TEST_IDS.collapse}>
          <Button
            size="sm"
            active={collapsed}
            disabled={running}
            onClick={() => {
              setCollapsed((c) => !c)
            }}
          >
            {collapsed ? 'Restore field' : 'Collapse field'}
          </Button>
        </span>
        <span data-testid={BENCH_TEST_IDS.zeroToggle}>
          <Button
            size="sm"
            active={zeroShown}
            onClick={() => {
              setZeroShown((shown) => !shown)
            }}
          >
            {zeroShown ? 'Hide late field' : 'Show late field'}
          </Button>
        </span>
        <span className="ml-auto" data-testid={BENCH_TEST_IDS.hovered}>
          {hovered ?? 'no dot under the pointer'}
        </span>
      </div>
      <div className="relative min-h-0 flex-1 bg-rx-field" data-testid={BENCH_TEST_IDS.field}>
        <div className="absolute inset-0" style={{ display: collapsed ? 'none' : 'block' }}>
          <canvas
            ref={canvasRef}
            className="block h-full w-full"
            role="img"
            aria-label={`Canvas bench: ${runs.toLocaleString('en-US')} generated dots. Scroll to zoom, drag to pan, F to snap, Esc for the full view.`}
            data-testid={BENCH_TEST_IDS.canvas}
          />
        </div>
        <div
          ref={stateRef}
          className="pointer-events-none absolute top-[var(--rx-space-sm)] right-[var(--rx-space-sm)] rounded-md border border-rx-border bg-rx-bar/85 px-2 py-1 font-mono text-micro text-rx-dim"
          data-testid={BENCH_TEST_IDS.state}
        />
        {result !== null ? (
          <table
            className="absolute right-[var(--rx-space-sm)] bottom-[var(--rx-space-sm)] rounded-md border border-rx-border bg-rx-bar/90 font-mono text-micro text-rx-dim tabular-nums"
            data-testid={BENCH_TEST_IDS.result}
            data-result={JSON.stringify(result)}
          >
            <tbody>
              {result.phases.map((p) => (
                <tr key={p.phase}>
                  <td className="px-2 py-0.5 text-rx-fg">{p.phase}</td>
                  <td className="px-2 py-0.5 text-right">{p.fps} fps</td>
                  <td className="px-2 py-0.5 text-right">p95 {p.frameP95Ms.toFixed(1)} ms</td>
                  <td className="px-2 py-0.5 text-right">draw {p.drawAvgMs.toFixed(2)} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        <div
          className="absolute bottom-[var(--rx-space-sm)] left-[var(--rx-space-sm)] overflow-hidden rounded-md border border-rx-border bg-rx-field"
          style={{ display: zeroShown ? 'block' : 'none', width: 320, height: 200 }}
          data-testid={BENCH_TEST_IDS.zero}
        >
          <canvas ref={zeroCanvasRef} className="block h-full w-full" role="img" aria-label="A second field, mounted while hidden" />
        </div>
        <div
          ref={zeroStateRef}
          className="pointer-events-none absolute bottom-[var(--rx-space-sm)] left-[340px] font-mono text-micro text-rx-dim"
          data-testid={BENCH_TEST_IDS.zeroState}
        />
      </div>
    </div>
  )
}
