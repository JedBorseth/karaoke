import { type Chart, isGolden, linesAt } from "@karaoke/dsp"
import type { MicId } from "../../audio/MicSettings.ts"
import type { SongPosition } from "../audio/AudioEngine.ts"
import type { TakeScoring } from "./takeScoring.ts"

/*
 * The singing stage on the TV: the notes of the line being sung as lanes,
 * each mic's pitch trace over them, and each mic's running score. A
 * requestAnimationFrame loop draws it from the take being scored and the
 * song clock, outside the view (like the lyrics wipe): a canvas for the
 * lanes, and text written into `[data-mic] [data-score]` and
 * `[data-mic] [data-rating]` for the scores.
 *
 * The geometry (`pageAt`, `notesOnPage`) is pure and tested.
 */

/** Seconds shown before a line's first note and after its last. */
const PAGE_LEAD = 0.4
const PAGE_TAIL = 0.6
/** Without lyrics, the notes go by in pages this long. */
export const PAGE_SECONDS = 8
/** A gap in a trace longer than this breaks its line. */
const TRACE_GAP_SECONDS = 0.12

export const micColors: Readonly<Record<MicId, string>> = { mic1: "#38bdf8", mic2: "#ff4fa3" }

/** The stretch of song the lanes show at `now`: the line being sung (or next), with a little either side. */
export interface Page {
  readonly from: number
  readonly to: number
}

/**
 * The page at `now`: the line being sung or coming up, or, for a chart with
 * no lyrics, the `PAGE_SECONDS` around it. `undefined` once the last line is
 * over.
 */
export const pageAt = (chart: Chart, now: number): Page | undefined => {
  if (chart.lines.length === 0) {
    if (chart.notes.length === 0) return undefined
    const from = Math.floor(Math.max(0, now) / PAGE_SECONDS) * PAGE_SECONDS
    return { from, to: from + PAGE_SECONDS }
  }
  const { current } = linesAt(chart, now)
  const line = current === undefined ? undefined : chart.lines[current]
  return line === undefined ? undefined : { from: line.startSeconds - PAGE_LEAD, to: line.endSeconds + PAGE_TAIL }
}

/** The indexes of the chart's notes on `page`. */
export const notesOnPage = (chart: Chart, page: Page): ReadonlyArray<number> => {
  const indexes: Array<number> = []
  chart.notes.forEach((note, index) => {
    if (note.endSeconds > page.from && note.startSeconds < page.to) indexes.push(index)
  })
  return indexes
}

/** A score as the TV shows it: "8,450". */
export const formatScore = (score: number): string => Math.round(score).toLocaleString("en-US")

interface ScoreRow {
  readonly mic: MicId
  readonly score: HTMLElement | null
  readonly rating: HTMLElement | null
}

const findRows = (node: HTMLElement): ReadonlyArray<ScoreRow> =>
  Array.from(node.querySelectorAll<HTMLElement>("[data-mic]")).flatMap((row) => {
    const mic = row.dataset.mic
    return mic === "mic1" || mic === "mic2"
      ? [
          {
            mic,
            score: row.querySelector<HTMLElement>("[data-score]"),
            rating: row.querySelector<HTMLElement>("[data-rating]")
          }
        ]
      : []
  })

const roundedRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) => {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

/** Draws one frame of `take` at song second `now` on a canvas `width` by `height` device pixels. */
const drawFrame = (ctx: CanvasRenderingContext2D, take: TakeScoring, now: number, width: number, height: number) => {
  ctx.clearRect(0, 0, width, height)
  const page = pageAt(take.chart, now)
  if (page === undefined) return
  const { lanes, chart } = take
  const scale = height / 260
  const noteHeight = Math.max(6, Math.min(22 * scale, height / (lanes.count() + 1)))
  const top = noteHeight / 2 + 4 * scale
  const usable = height - noteHeight - 8 * scale
  const yOf = (place: number) => top + place * usable
  const xOf = (seconds: number) => ((seconds - page.from) / (page.to - page.from)) * width

  // Faint lanes, one per semitone.
  ctx.strokeStyle = "rgba(255, 255, 255, 0.05)"
  ctx.lineWidth = 1
  for (let lane = 0; lane < lanes.count(); lane++) {
    const y = Math.round(yOf(lane / Math.max(1, lanes.count() - 1))) + 0.5
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(width, y)
    ctx.stroke()
  }

  // The notes, filling in as they are hit.
  for (const index of notesOnPage(chart, page)) {
    const note = chart.notes[index]
    if (note === undefined) continue
    const x = xOf(note.startSeconds)
    const w = Math.max(noteHeight * 0.6, xOf(note.endSeconds) - x)
    const y = yOf(lanes.place(note.midi)) - noteHeight / 2
    const golden = isGolden(note)
    roundedRect(ctx, x, y, w, noteHeight, noteHeight / 2)
    ctx.fillStyle = golden ? "rgba(255, 214, 10, 0.28)" : "rgba(255, 255, 255, 0.16)"
    ctx.fill()
    const hit = take.noteHit(index)
    if (hit > 0) {
      ctx.save()
      ctx.clip()
      ctx.fillStyle = golden ? "rgba(255, 214, 10, 0.9)" : "rgba(52, 211, 153, 0.85)"
      ctx.fillRect(x, y, w * hit, noteHeight)
      ctx.restore()
    }
    if (golden) {
      ctx.strokeStyle = "rgba(255, 214, 10, 0.9)"
      ctx.lineWidth = 2 * scale
      roundedRect(ctx, x, y, w, noteHeight, noteHeight / 2)
      ctx.stroke()
    }
  }

  // Each singer's pitch, as heard, placed in the octave of the nearest note.
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  for (const part of take.parts) {
    const trace = part.trace
    ctx.strokeStyle = micColors[part.mic]
    ctx.lineWidth = Math.max(3, noteHeight * 0.35)
    ctx.beginPath()
    let drawing = false
    let last = Number.NEGATIVE_INFINITY
    for (let i = 0; i < trace.length; i++) {
      const at = take.placedAt(part, trace.secondsAt(i))
      const midi = trace.midiAt(i)
      if (at < page.from || at > page.to || at > now || !Number.isFinite(midi)) {
        drawing = false
        continue
      }
      const near = part.scorer.noteNear(at) ?? midi
      const x = xOf(at)
      const y = yOf(lanes.placeSung(midi, near))
      if (drawing && at - last <= TRACE_GAP_SECONDS) ctx.lineTo(x, y)
      else ctx.moveTo(x, y)
      drawing = true
      last = at
    }
    ctx.stroke()
  }

  // Where the song is now.
  const cursor = Math.round(Math.min(width, Math.max(0, xOf(now)))) + 0.5
  ctx.strokeStyle = "rgba(255, 255, 255, 0.6)"
  ctx.lineWidth = 2 * scale
  ctx.beginPath()
  ctx.moveTo(cursor, 0)
  ctx.lineTo(cursor, height)
  ctx.stroke()
}

/**
 * Starts drawing into `node` (which holds a `canvas` and the score rows);
 * returns how to name the take to draw (its track id) and how to stop.
 */
export const drawStage = (
  node: HTMLElement,
  takeNow: () => TakeScoring | undefined,
  positionAt: (performanceNow: number) => SongPosition | undefined
) => {
  let trackId: string | null = null
  let frame = 0
  let rows: ReadonlyArray<ScoreRow> = []
  const shown = new WeakMap<HTMLElement, string>()
  const write = (element: HTMLElement | null, text: string) => {
    if (element === null || shown.get(element) === text) return
    shown.set(element, text)
    element.textContent = text
  }

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick)
    const canvas = node.querySelector("canvas")
    const take = takeNow()
    const position = positionAt(now)
    // The view adds the score rows once the mics are checked, and may redraw them.
    rows = findRows(node)
    const drawing = take !== undefined && take.key === trackId ? take : undefined
    for (const row of rows) {
      const part = drawing?.part(row.mic)
      write(row.score, formatScore(part?.scorer.score() ?? 0))
      write(row.rating, part?.rating ?? "")
    }
    if (canvas === null) return
    const ratio = globalThis.devicePixelRatio || 1
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio))
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    const ctx = canvas.getContext("2d")
    if (ctx === null) return
    if (drawing === undefined || position === undefined || position.trackId !== trackId) {
      // Counting in: the first line's notes, waiting.
      if (drawing !== undefined) drawFrame(ctx, drawing, 0, width, height)
      else ctx.clearRect(0, 0, width, height)
      return
    }
    drawFrame(ctx, drawing, position.seconds, width, height)
  }

  return {
    update: (next: string) => {
      trackId = next
      if (frame === 0) frame = requestAnimationFrame(tick)
    },
    stop: () => cancelAnimationFrame(frame)
  }
}
