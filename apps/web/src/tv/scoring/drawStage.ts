import type { MicId } from "../../audio/MicSettings.ts"
import type { SongPosition } from "../audio/AudioEngine.ts"
import { medianOf, nextScale, renderSize } from "../visuals/scenes.ts"
import { FlatStage } from "./flatStage.ts"
import { easeTowards } from "./stageGeometry.ts"
import { formatScore, ratingColors } from "./stageStyle.ts"
import type { TakeScoring } from "./takeScoring.ts"
import { Combo, fitCamera } from "./trackGeometry.ts"
import { type TrackPulse, TrackScene } from "./trackScene.ts"

/*
 * The singing stage's frame loop, run from requestAnimationFrame outside
 * the view (like the lyrics wipe). Each frame it draws the take on stage
 * at the song's second, in 3D (`trackScene.ts`), or flat (`flatStage.ts`)
 * on a TV without WebGL or once it has lost it, and writes the HUD: each
 * mic's running score counting up in `[data-mic] [data-score]`, its latest
 * line rating in `[data-rating]` (popping in, in its color as `--rating`), and its run of notes hit in a row in
 * `[data-combo]` (with `data-hot` on the row from `HOT_COMBO` up).
 *
 * The view gives it:
 * - `canvas[data-track]`: the 3D track's canvas, over the whole screen;
 * - `[data-aim]`: where on the screen the lanes go at the sing gate;
 * - `canvas[data-flat]`: the flat stage's canvas, inside the aim.
 * Drawing flat, it marks `node` `data-stage="flat"` for the HUD to make room.
 *
 * Like the visuals, the track is drawn at most at 1920 × 1080, and smaller
 * (down to `MIN_TRACK_SCALE`) while frames come slower than about 50 a
 * second (`nextScale`).
 */

/** A run of this many notes in a row sets the row on fire. */
export const HOT_COMBO = 10
/**
 * The smallest share of its full size the track draws at when frames come
 * slow: smaller, its words and edges would blur (the visuals go lower).
 */
const MIN_TRACK_SCALE = 0.6
/** How often to look where the aim is on the screen, in milliseconds. */
const AIM_EVERY_MS = 500

interface Row {
  readonly mic: MicId
  readonly row: HTMLElement
  readonly score: HTMLElement | null
  readonly rating: HTMLElement | null
  readonly combo: HTMLElement | null
}

const findRows = (node: HTMLElement): ReadonlyArray<Row> =>
  Array.from(node.querySelectorAll<HTMLElement>("[data-mic]")).flatMap((row) => {
    const mic = row.dataset.mic
    return mic === "mic1" || mic === "mic2"
      ? [
          {
            mic,
            row,
            score: row.querySelector<HTMLElement>("[data-score]"),
            rating: row.querySelector<HTMLElement>("[data-rating]"),
            combo: row.querySelector<HTMLElement>("[data-combo]")
          }
        ]
      : []
  })

/** What the combo reads on the HUD: nothing until there's a run worth calling one. */
export const comboText = (combo: number): string => (combo >= 2 ? `${combo} combo` : "")

type Drawer =
  | { readonly _tag: "Track"; readonly scene: TrackScene }
  | { readonly _tag: "Flat"; readonly stage: FlatStage }
  | { readonly _tag: "None" }

/**
 * Starts drawing into `node` (which holds the canvases, the aim and the
 * score rows); returns how to name the take to draw (its track id) and how
 * to stop. `pulseAt` is the song's beat as the visuals draw it, if they do.
 */
export const drawStage = (
  node: HTMLElement,
  takeNow: () => TakeScoring | undefined,
  positionAt: (performanceNow: number) => SongPosition | undefined,
  pulseAt: (performanceNow: number) => TrackPulse | null = () => null
) => {
  let trackId: string | null = null
  let frame = 0
  let lastFrame: number | undefined
  let drawer: Drawer | undefined
  let drawingOf: TakeScoring | undefined
  let aimedAt = Number.NEGATIVE_INFINITY
  let aimKey = ""
  let scale = 1
  const gaps: Array<number> = []
  const combos = new Map<MicId, Combo>()
  const shownScores = new Map<MicId, number>()
  const shown = new WeakMap<HTMLElement, string>()
  const calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")
  const write = (element: HTMLElement | null, text: string) => {
    if (element === null || shown.get(element) === text) return
    shown.set(element, text)
    element.textContent = text
  }

  /** The 3D track when the browser can draw it (and hasn't lost it), else the flat stage. */
  const pickDrawer = (tryTrack: boolean): Drawer => {
    const track = node.querySelector<HTMLCanvasElement>("canvas[data-track]")
    if (track !== null && tryTrack) {
      const scene = TrackScene.create(track)
      if (scene !== null) return { _tag: "Track", scene }
    }
    const flat = node.querySelector<HTMLCanvasElement>("canvas[data-flat]")
    if (flat === null) return { _tag: "None" }
    track?.setAttribute("data-off", "")
    flat.setAttribute("data-on", "")
    node.setAttribute("data-stage", "flat")
    return { _tag: "Flat", stage: new FlatStage(flat) }
  }

  /** Points the camera so the lanes fill the aim, when the screen or the layout has moved. */
  const aim = (scene: TrackScene, performanceNow: number) => {
    if (performanceNow - aimedAt < AIM_EVERY_MS) return
    aimedAt = performanceNow
    const box = node.querySelector<HTMLElement>("[data-aim]")?.getBoundingClientRect()
    const view = { width: globalThis.innerWidth, height: globalThis.innerHeight }
    if (box === undefined || box.height <= 0) return
    const device = globalThis.devicePixelRatio || 1
    const ratio = (renderSize(view.width * device, view.height * device).width / Math.max(1, view.width)) * scale
    const key = [view.width, view.height, box.left, box.top, box.right, box.bottom, ratio].join()
    if (key === aimKey) return
    aimKey = key
    scene.aim(view, fitCamera(view, box), ratio)
  }

  const writeHud = (drawing: TakeScoring | undefined, dt: number) => {
    // The view adds the score rows once the mics are checked, and may redraw them.
    for (const { mic, row, score, rating, combo } of findRows(node)) {
      const part = drawing?.part(mic)
      const target = part?.scorer.score() ?? 0
      const eased = easeTowards(shownScores.get(mic) ?? 0, target, dt)
      shownScores.set(mic, eased)
      write(score, formatScore(eased))
      const rated = part?.rating ?? ""
      if (rating !== null && shown.get(rating) !== rated) {
        // A new line rating lands with a pop, in its color.
        rating.style.setProperty("--rating", ratingColors[rated] ?? "")
        if (rated !== "" && calm?.matches !== true) {
          rating.animate?.(
            [
              { transform: "scale(1.6)", opacity: 0 },
              { transform: "scale(0.94)", opacity: 1, offset: 0.6 },
              { transform: "scale(1)" }
            ],
            { duration: 380, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" }
          )
        }
        write(rating, rated)
      }
      const run = combos.get(mic)?.current ?? 0
      const text = comboText(run)
      if (combo !== null && shown.get(combo) !== text) {
        // A combo that grows pops.
        if (run >= 2 && calm?.matches !== true) {
          combo.animate?.([{ transform: "scale(1.35)" }, { transform: "scale(1)" }], {
            duration: 220,
            easing: "cubic-bezier(0.34, 1.56, 0.64, 1)"
          })
        }
        write(combo, text)
      }
      if (run >= HOT_COMBO) row.setAttribute("data-hot", "")
      else row.removeAttribute("data-hot")
    }
  }

  const tick = (performanceNow: number) => {
    frame = requestAnimationFrame(tick)
    const gap = lastFrame === undefined ? 0 : performanceNow - lastFrame
    const dt = Math.min(0.1, Math.max(0, gap / 1000))
    lastFrame = performanceNow
    // Each second, draw smaller if frames came slow, bigger once they come at 60.
    if (gap > 0 && gap < 250) gaps.push(gap)
    if (gaps.length >= 60) {
      const next = Math.max(MIN_TRACK_SCALE, nextScale(scale, medianOf(gaps)))
      gaps.length = 0
      if (next !== scale) {
        scale = next
        aimedAt = Number.NEGATIVE_INFINITY
      }
    }
    const take = takeNow()
    // The song where it is now, not when the frame began: the callbacks before this one can take a while.
    const position = positionAt(performance.now())
    const drawing = take !== undefined && take.key === trackId ? take : undefined
    // Counting in, the stage waits at the song's start.
    const seconds = position !== undefined && position.trackId === trackId ? position.seconds : 0
    if (drawing !== drawingOf) {
      drawingOf = drawing
      shownScores.clear()
      combos.clear()
    }
    for (const part of drawing?.parts ?? []) {
      if (drawing === undefined) break
      let combo = combos.get(part.mic)
      if (combo === undefined) {
        combo = new Combo()
        // Joining partway (a reload mid-song, a mic plugged in late), the notes gone by weren't missed.
        combo.skipTo(drawing.chart, seconds)
        combos.set(part.mic, combo)
      }
      combo.judge(drawing.chart, seconds, (index) => part.scorer.noteHit(index))
    }
    writeHud(drawing, dt)

    drawer ??= pickDrawer(true)
    if (drawer._tag === "Track" && drawer.scene.lost) {
      drawer.scene.dispose()
      drawer = pickDrawer(false)
    }
    switch (drawer._tag) {
      case "Track": {
        aim(drawer.scene, performanceNow)
        if (drawing === undefined) drawer.scene.clear()
        else
          drawer.scene.render({
            take: drawing,
            now: seconds,
            clock: performanceNow / 1000,
            dt,
            pulse: pulseAt(performanceNow),
            calm: calm?.matches === true
          })
        return
      }
      case "Flat": {
        if (drawing === undefined) drawer.stage.clear()
        else drawer.stage.render(drawing, seconds, performanceNow / 1000, dt)
        return
      }
      case "None":
        return
    }
  }

  return {
    update: (next: string) => {
      trackId = next
      if (frame === 0) frame = requestAnimationFrame(tick)
    },
    stop: () => {
      cancelAnimationFrame(frame)
      if (drawer?._tag === "Track") drawer.scene.dispose()
    }
  }
}
