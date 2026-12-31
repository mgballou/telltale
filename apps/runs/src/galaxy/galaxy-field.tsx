// `GalaxyField` for Index, Project and the still pictures on Compare. It mounts a GalaxyScene from
// an effect and hands it each new view; the scene keeps the camera, fades and hover outside React.
// What the field drew goes straight to `data-state` on its box, as JSON
// counts, not through React state.
//
// The snap HUD: the scene
// draws the brackets on the canvas and tells React only when the badge's project or the zoom figure
// changes. The badge follows its galaxy each frame through a style write, not a render.
//
// The canvas is one Tab stop. While it has the keys, the hint in the corner says what they do, and a
// live region says the project or run they are on, once the person stops on it. Behind the Index's
// canvas is the list of its projects, for a screen reader: buttons that open them, out of the Tab order.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { KeyHint } from '@/components/primitives/key-hint'
import { useForcedColors } from '@/lib/platform'
import { cn } from '@/lib/utils'

import type { ProjectGalaxy } from '../reader/api'
import { GalaxyScene, readPalette } from './galaxy-scene'
import type { GalaxyFieldState, HoverVia, KeyTarget, SearchMatches, SnapHudView, ViewMeta } from './galaxy-scene'
import type { FieldGalaxy, FieldView, GalaxyRow } from './layout'
import { snapBadgeText } from './snap'
import { projectWords, runWords } from './words'

export const GALAXY_FIELD_TEST_ID = 'galaxy-field'

/** The badge keeps this far inside the field when its galaxy's brackets run off an edge. */
const BADGE_MARGIN_PX = 8
/** The live region waits this long on one project or run, so a held arrow says only where it stopped. */
export const SAY_AFTER_MS = 300

/** What the keys do, in the corner while the canvas has them. */
export const KEYS_HINT = {
  index: 'arrows move · Enter opens · Esc zooms out · Tab leaves',
  project: 'arrows move · Enter opens · Esc goes back · Tab leaves',
} as const
/** The same for a screen reader, as the canvas's description. */
const KEYS_WORDS = {
  index: 'Arrow keys move between projects by place, Home and End go to the first and last, Enter opens one, F opens the one in the middle, Escape zooms out and Tab leaves. The list of projects follows.',
  project: 'Arrow keys move between runs by place, Home and End go to the newest and oldest, Enter opens one, Escape goes back to all projects and Tab leaves. The runs table holds the same runs.',
} as const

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
  readonly onHoverRun?: (run: GalaxyRow | null, anchor: { readonly x: number; readonly y: number } | null, via: HoverVia) => void
  /** Project mode opens Record. The Index passes none: a click on the full index opens nothing. */
  readonly onClickRun?: (run: GalaxyRow) => void
  /** F or double-click picked a project; the camera snaps to it either way. */
  readonly onSnapProject?: (project: ProjectGalaxy['project']) => void
  /** The project or run the arrow keys start on, read as the field mounts. */
  readonly startAt?: string | null
  /** The arrow keys moved to this project or run. */
  readonly onCursor?: (id: string) => void
  /** What the pointer and the keys do, bottom right. The keys' own hint takes its place while they are in use. */
  readonly hint?: string | null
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

const NO_GALAXIES: readonly FieldGalaxy[] = []

/** Says what the keys are on, politely, once they rest there. */
function Said({ target }: { readonly target: KeyTarget | null }) {
  const [said, setSaid] = useState('')
  // A new view of the same project with the same figures is the same words, and is not said again.
  const words = target === null ? '' : target.kind === 'project' ? projectWords(target.galaxy) : runWords(target.row)
  useEffect(() => {
    if (words === '') {
      setSaid('')
      return
    }
    const timer = setTimeout(() => {
      setSaid(words)
    }, SAY_AFTER_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [words])
  return (
    <p role="status" aria-live="polite" className="sr-only" data-testid="galaxy-said">
      {said}
    </p>
  )
}

interface ProjectListProps {
  readonly galaxies: readonly FieldGalaxy[]
  readonly onOpen: ((project: ProjectGalaxy['project']) => void) | undefined
  /** A screen reader put focus on this project: the canvas rings it. */
  readonly onPoint: (id: string) => void
  readonly onLeave: () => void
}

/** The Index's projects as text, for a screen reader. Tab passes it by: the canvas is the Tab stop. */
function ProjectList({ galaxies, onOpen, onPoint, onLeave }: ProjectListProps) {
  const items = useMemo(() => galaxies.map((galaxy) => ({ project: galaxy.project, words: projectWords(galaxy) })), [galaxies])
  if (items.length === 0) return null
  return (
    <ul className="sr-only" aria-label="Projects" data-testid="galaxy-list">
      {items.map(({ project, words }) => (
        <li key={project.id}>
          <button type="button" tabIndex={-1} onClick={() => onOpen?.(project)} onFocus={() => { onPoint(project.id) }} onBlur={onLeave}>
            {words}
          </button>
        </li>
      ))}
    </ul>
  )
}

export function GalaxyField({ mode, focused = mode === 'project', view, meta, fitKey, ariaLabel, search = null, matched = null, hoveredRunId = null, onHoverRun, onClickRun, onSnapProject, startAt = null, onCursor, hint = null, children }: GalaxyFieldProps) {
  const still = mode === 'compareSnapshot'
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const badgeRef = useRef<HTMLDivElement>(null)
  const badgeAt = useRef<{ readonly x: number; readonly y: number } | null>(null)
  const sceneRef = useRef<GalaxyScene | null>(null)
  const fitKeyRef = useRef<string | null>(null)
  const [hud, setHud] = useState<SnapHudView | null>(null)
  const [target, setTarget] = useState<KeyTarget | null>(null)
  const forced = useForcedColors()
  const keysId = useId()
  const cursorRef = useRef(startAt)
  // The scene reads the newest callbacks without being rebuilt when they change.
  const hoverRef = useRef(onHoverRun)
  const clickRef = useRef(onClickRun)
  const snapRef = useRef(onSnapProject)
  const onCursorRef = useRef(onCursor)
  useEffect(() => {
    hoverRef.current = onHoverRun
    clickRef.current = onClickRun
    snapRef.current = onSnapProject
    onCursorRef.current = onCursor
  }, [onHoverRun, onClickRun, onSnapProject, onCursor])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const scene = new GalaxyScene(canvas, {
      projectMode: focused,
      still,
      palette: readPalette(document.documentElement),
      startAt: cursorRef.current,
      onHoverRun: (run, anchor, via) => {
        hoverRef.current?.(run, anchor, via)
      },
      onKeyTarget: (next) => {
        setTarget(next)
        if (next === null) return
        cursorRef.current = next.id
        onCursorRef.current?.(next.id)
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
    // A contrast theme turned on or off gives the canvas other colors to read.
  }, [still, focused, forced])

  useEffect(() => {
    const scene = sceneRef.current
    if (scene === null) return
    const refit = fitKeyRef.current !== fitKey
    fitKeyRef.current = fitKey
    scene.setView(view, meta, refit)
  }, [view, meta, fitKey, still, focused, forced])

  useEffect(() => {
    sceneRef.current?.setSearch(search)
  }, [search, still, focused, forced])

  useEffect(() => {
    sceneRef.current?.setMatched(hoveredRunId === null ? matched : new Set([hoveredRunId]))
  }, [matched, hoveredRunId, still, focused, forced])

  // A badge that has just appeared, or whose name changed width, goes where the last frame asked.
  useLayoutEffect(() => {
    placeBadge(badgeRef.current, boxRef.current, badgeAt.current)
  }, [hud])

  const place = focused ? 'project' : 'index'
  return (
    <div ref={boxRef} className="relative h-full w-full overflow-hidden bg-rx-field" data-testid={GALAXY_FIELD_TEST_ID} data-mode={mode}>
      <canvas
        ref={canvasRef}
        className={cn('block h-full w-full', !still && 'touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-rx-focus')}
        role={still ? 'img' : 'application'}
        aria-label={ariaLabel}
        aria-describedby={still ? undefined : keysId}
        tabIndex={still ? undefined : 0}
        data-focus-key={still ? undefined : 'galaxy'}
        data-focus-home={still ? undefined : ''}
        data-testid="galaxy-canvas"
      />
      {still ? null : (
        <>
          <p id={keysId} hidden>
            {KEYS_WORDS[place]}
          </p>
          <Said target={target} />
          {place === 'index' ? (
            <ProjectList
              galaxies={view?.projectGalaxies ?? NO_GALAXIES}
              onOpen={onSnapProject}
              onPoint={(id) => sceneRef.current?.pointTo(id)}
              onLeave={() => sceneRef.current?.releaseKeys()}
            />
          ) : null}
          {target !== null || hint !== null ? (
            <div className="pointer-events-none absolute right-[var(--rx-space-md)] bottom-[var(--rx-space-md)]" data-testid={target !== null ? 'galaxy-keys-hint' : 'galaxy-hint'}>
              <KeyHint variant="hud" keys={target !== null ? KEYS_HINT[place] : (hint ?? '')} />
            </div>
          ) : null}
        </>
      )}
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
