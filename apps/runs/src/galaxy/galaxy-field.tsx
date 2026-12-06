// `GalaxyField`, `mode='index'` only so far. It mounts a GalaxyScene from
// an effect and hands it each new view; the scene keeps the camera, fades and hover outside React.
// What the field drew goes straight to `data-state` on its box, as JSON
// counts, not through React state.

import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

import type { IndexRow, IndexView } from '../reader/api'
import { GalaxyScene, readPalette } from './galaxy-scene'
import type { GalaxyFieldState, ViewMeta } from './galaxy-scene'

export const GALAXY_FIELD_TEST_ID = 'galaxy-field'

export interface GalaxyFieldProps {
  readonly mode: 'index'
  readonly view: IndexView | null
  readonly meta: ViewMeta
  /** Changes when the camera should go back to the full view: a new range. */
  readonly fitKey: string
  readonly ariaLabel: string
  readonly onHoverRun?: (run: IndexRow | null, anchor: { readonly x: number; readonly y: number } | null) => void
  /** Project mode opens Record. The Index passes none: a click on the full index opens nothing. */
  readonly onClickRun?: (run: IndexRow) => void
  /** Overlays over the canvas: the loading and empty prompts, the error banner, the key hint. */
  readonly children?: ReactNode
}

function writeState(el: HTMLElement | null, state: GalaxyFieldState): void {
  if (el === null) return
  el.dataset['state'] = JSON.stringify(state)
}

export function GalaxyField({ mode, view, meta, fitKey, ariaLabel, onHoverRun, onClickRun, children }: GalaxyFieldProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<GalaxyScene | null>(null)
  const fitKeyRef = useRef<string | null>(null)
  // The scene reads the newest callbacks without being rebuilt when they change.
  const hoverRef = useRef(onHoverRun)
  const clickRef = useRef(onClickRun)
  useEffect(() => {
    hoverRef.current = onHoverRun
    clickRef.current = onClickRun
  }, [onHoverRun, onClickRun])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const scene = new GalaxyScene(canvas, {
      palette: readPalette(document.documentElement),
      onHoverRun: (run, anchor) => {
        hoverRef.current?.(run, anchor)
      },
      onClickRun: (run) => {
        clickRef.current?.(run)
      },
      onState: (state) => {
        writeState(boxRef.current, state)
      },
    })
    sceneRef.current = scene
    fitKeyRef.current = null
    return () => {
      sceneRef.current = null
      scene.destroy()
    }
  }, [])

  useEffect(() => {
    const scene = sceneRef.current
    if (scene === null) return
    const refit = fitKeyRef.current !== fitKey
    fitKeyRef.current = fitKey
    scene.setView(view, meta, refit)
  }, [view, meta, fitKey])

  return (
    <div ref={boxRef} className="relative h-full w-full overflow-hidden bg-rx-field" data-testid={GALAXY_FIELD_TEST_ID} data-mode={mode}>
      <canvas ref={canvasRef} className="block h-full w-full touch-none" role="application" aria-label={ariaLabel} data-testid="galaxy-canvas" />
      {children}
    </div>
  )
}
