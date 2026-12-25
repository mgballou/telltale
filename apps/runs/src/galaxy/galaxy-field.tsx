// `GalaxyField` for Index, Project and the still pictures on Compare. It mounts a GalaxyScene from
// an effect and hands it each new view; the scene keeps the camera, fades and hover outside React.
// What the field drew goes straight to `data-state` on its box, as JSON
// counts, not through React state.
//
// The snap HUD: the scene
// draws the brackets on the canvas and tells React only when the badge's project or the zoom figure
// changes. The badge follows its galaxy each frame through a style write, not a render.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { KeyHint } from '@/components/primitives/key-hint'
import { cn } from '@/lib/utils'

import type { ProjectGalaxy } from '../reader/api'
import { GalaxyScene, readPalette } from './galaxy-scene'
import type { GalaxyFieldState, SearchMatches, SnapHudView, ViewMeta } from './galaxy-scene'
import type { FieldView, GalaxyRow } from './layout'
import { snapBadgeText } from './snap'

export const GALAXY_FIELD_TEST_ID = 'galaxy-field'

/** The badge keeps this far inside the field when its galaxy's brackets run off an edge. */
const BADGE_MARGIN_PX = 8

export interface GalaxyFieldProps {
  /** `compareSnapshot` holds still: only a dot's tooltip answers the pointer, and the wheel scrolls the page. */
  readonly mode: 'index' | 'project' | 'compareSnapshot'
  /** Fits the one galaxy in the view, without its tab, as Project does. */
  readonly focused?: boolean
  readonly view: FieldView | null
  /** Goes into the `runs:index-frame` or `runs:project-frame` mark; null sets no mark. */
  readonly meta: ViewMeta | null
  /** Changes when the camera should go back to the full view: a new range. */
  readonly fitKey: string
  readonly ariaLabel: string
  /** The search palette's matches while it shows some: they ring white and the rest turn gray. */
  readonly search?: SearchMatches | null
  /** Runs to ring in white, such as a trend chart's hovered day; every dot keeps its color. */
  readonly matched?: ReadonlySet<string> | null
  /** One run hovered outside the field, such as a table row: its dot alone gets the white ring. */
  readonly hoveredRunId?: string | null
  readonly onHoverRun?: (run: GalaxyRow | null, anchor: { readonly x: number; readonly y: number } | null) => void
  /** Project mode opens Record. The Index passes none: a click on the full index opens nothing. */
  readonly onClickRun?: (run: GalaxyRow) => void
  /** F or double-click picked a project; the camera snaps to it either way. */
  readonly onSnapProject?: (project: ProjectGalaxy['project']) => void
  /** Overlays over the canvas: the loading and empty prompts, the error banner, the key hint. */
  readonly children?: ReactNode
}

function writeState(el: HTMLElement | null, state: GalaxyFieldState): void {
  if (el === null) return
  el.dataset['state'] = JSON.stringify(state)
}

/** Puts the badge's top-left corner at (x, y), kept inside the field. */
function placeBadge(badge: HTMLElement | null, box: HTMLElement | null, at: { readonly x: number; readonly y: number } | null): void {
  if (badge === null || box === null || at === null) return
  const maxX = Math.max(BADGE_MARGIN_PX, box.clientWidth - badge.offsetWidth - BADGE_MARGIN_PX)
  const maxY = Math.max(BADGE_MARGIN_PX, box.clientHeight - badge.offsetHeight - BADGE_MARGIN_PX)
  const x = Math.min(maxX, Math.max(BADGE_MARGIN_PX, at.x))
  const y = Math.min(maxY, Math.max(BADGE_MARGIN_PX, at.y))
  badge.style.transform = `translate(${String(Math.round(x))}px, ${String(Math.round(y))}px)`
}

export function GalaxyField({ mode, focused = mode === 'project', view, meta, fitKey, ariaLabel, search = null, matched = null, hoveredRunId = null, onHoverRun, onClickRun, onSnapProject, children }: GalaxyFieldProps) {
  const still = mode === 'compareSnapshot'
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const badgeRef = useRef<HTMLDivElement>(null)
  const badgeAt = useRef<{ readonly x: number; readonly y: number } | null>(null)
  const sceneRef = useRef<GalaxyScene | null>(null)
  const fitKeyRef = useRef<string | null>(null)
  const [hud, setHud] = useState<SnapHudView | null>(null)
  // The scene reads the newest callbacks without being rebuilt when they change.
  const hoverRef = useRef(onHoverRun)
  const clickRef = useRef(onClickRun)
  const snapRef = useRef(onSnapProject)
  useEffect(() => {
    hoverRef.current = onHoverRun
    clickRef.current = onClickRun
    snapRef.current = onSnapProject
  }, [onHoverRun, onClickRun, onSnapProject])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const scene = new GalaxyScene(canvas, {
      projectMode: focused,
      still,
      palette: readPalette(document.documentElement),
      onHoverRun: (run, anchor) => {
        hoverRef.current?.(run, anchor)
      },
      onClickRun: (run) => {
        clickRef.current?.(run)
      },
      onSnapProject: (project) => {
        snapRef.current?.(project)
      },
      onSnapHud: setHud,
      placeSnapBadge: (x, y) => {
        badgeAt.current = { x, y }
        placeBadge(badgeRef.current, boxRef.current, badgeAt.current)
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
  }, [still, focused])

  useEffect(() => {
    const scene = sceneRef.current
    if (scene === null) return
    const refit = fitKeyRef.current !== fitKey
    fitKeyRef.current = fitKey
    scene.setView(view, meta, refit)
  }, [view, meta, fitKey, still, focused])

  useEffect(() => {
    sceneRef.current?.setSearch(search)
  }, [search, still, focused])

  useEffect(() => {
    sceneRef.current?.setMatched(hoveredRunId === null ? matched : new Set([hoveredRunId]))
  }, [matched, hoveredRunId, still, focused])

  // A badge that has just appeared, or whose name changed width, goes where the last frame asked.
  useLayoutEffect(() => {
    placeBadge(badgeRef.current, boxRef.current, badgeAt.current)
  }, [hud])

  return (
    <div ref={boxRef} className="relative h-full w-full overflow-hidden bg-rx-field" data-testid={GALAXY_FIELD_TEST_ID} data-mode={mode}>
      <canvas ref={canvasRef} className={cn('block h-full w-full', !still && 'touch-none')} role={still ? 'img' : 'application'} aria-label={ariaLabel} data-testid="galaxy-canvas" />
      {hud !== null ? (
        <>
          <div ref={badgeRef} className="pointer-events-none absolute top-0 left-0" data-testid="snap-badge">
            <KeyHint variant="snapBadge" keys={snapBadgeText(hud.name)} />
          </div>
          <div className="pointer-events-none absolute top-[var(--rx-space-md)] right-[var(--rx-space-md)]" data-testid="snap-zoom">
            <KeyHint variant="hud" keys={hud.zoomText} />
          </div>
        </>
      ) : null}
      {children}
    </div>
  )
}
