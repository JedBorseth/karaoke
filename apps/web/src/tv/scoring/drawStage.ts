import type { MicId } from "../../audio/MicSettings.ts"
import type { SongPosition } from "../audio/AudioEngine.ts"
import { Combo } from "./combo.ts"
import { FlatStage, type StagePulse } from "./flatStage.ts"
import { easeTowards } from "./stageGeometry.ts"
import { formatScore, ratingColors } from "./stageStyle.ts"
import type { TakeScoring } from "./takeScoring.ts"

/*
 * The singing stage's frame loop, run from requestAnimationFrame outside
 * the view (like the lyrics wipe). Each frame it draws the take on stage
 * at the song's second into `canvas[data-stage]` (`flatStage.ts`), and
 * writes the HUD: each
 * mic's running score counting up in `[data-mic] [data-score]`, its latest
 * line rating in `[data-rating]` (popping in, in its color as `--rating`), and its run of notes hit in a row in
 * `[data-combo]` (with `data-hot` on the row from `HOT_COMBO` up).
 */

/** A run of this many notes in a row sets the row on fire. */
export const HOT_COMBO = 10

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

/**
 * Starts drawing into `node` (which holds the stage's canvas and the
 * score rows); returns how to name the take to draw (its track id) and how
 * to stop. `pulseAt` is the song's beat as the visuals draw it, if they do.
 */
export const drawStage = (
  node: HTMLElement,
  takeNow: () => TakeScoring | undefined,
  positionAt: (performanceNow: number) => SongPosition | undefined,
  pulseAt: (performanceNow: number) => StagePulse | null = () => null
) => {
  let trackId: string | null = null
  let frame = 0
  let lastFrame: number | undefined
  let stage: FlatStage | null | undefined
  let drawingOf: TakeScoring | undefined
  const combos = new Map<MicId, Combo>()
  const shownScores = new Map<MicId, number>()
  const shown = new WeakMap<HTMLElement, string>()
  const calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")
  const write = (element: HTMLElement | null, text: string) => {
    if (element === null || shown.get(element) === text) return
    shown.set(element, text)
    element.textContent = text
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

    if (stage === undefined) {
      const canvas = node.querySelector<HTMLCanvasElement>("canvas[data-stage]")
      stage = canvas === null ? null : new FlatStage(canvas)
    }
    if (stage === null) return
    if (drawing === undefined) stage.clear()
    else stage.render(drawing, seconds, performanceNow / 1000, dt, pulseAt(performanceNow))
  }

  return {
    update: (next: string) => {
      trackId = next
      if (frame === 0) frame = requestAnimationFrame(tick)
    },
    stop: () => {
      cancelAnimationFrame(frame)
    }
  }
}
