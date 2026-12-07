import { type Chart, isGolden, noteName, semitonesOff } from "@karaoke/dsp"
import type { MicId } from "../../audio/MicSettings.ts"
import type { SongPosition } from "../audio/AudioEngine.ts"
import {
  across,
  beadsInWindow,
  easeTowards,
  hueOfPlace,
  layoutWords,
  lineStartsInWindow,
  notesInWindow,
  SING_LINE,
  Sparks,
  type StageWindow,
  windowAt,
  wordsInWindow
} from "./stageGeometry.ts"
import type { MicPart, TakeScoring } from "./takeScoring.ts"

/*
 * The singing stage on the TV, drawn on a canvas from a
 * requestAnimationFrame loop outside the view (like the lyrics wipe). The
 * song streams right to left past a glowing sing line (`stageGeometry.ts`
 * places everything):
 *
 * - the notes to hit, as glass capsules on semitone lanes, tinted by pitch
 *   (golden notes in gold), filling with light as they are hit and
 *   throwing sparks off the sing line;
 * - each mic's pitch as a comet: an orb on the sing line where the singer
 *   is, flaring when they're on the note, with its trail over the notes
 *   just sung;
 * - the words along the bottom, each under the moment it is sung, lit as
 *   it is sung;
 * - count-in beads rolling up to a line after a rest, and a line's rating
 *   floating up off the sing line once it's rated.
 *
 * Each mic's running score counts up in `[data-mic] [data-score]`, and its
 * latest rating shows in `[data-mic] [data-rating]`.
 */

/** A gap in a trace longer than this breaks its line. */
const TRACE_GAP_SECONDS = 0.12
/** The orb shows while the singer's latest pitch is at most this old. */
const ORB_SECONDS = 0.25
/** Within this many semitones of the note, the singer is on it. */
const ON_PITCH_SEMITONES = 0.5
/** How long a rating floats up off the sing line, in seconds. */
const RATING_SECONDS = 1.6
/** A note this much hit flares. */
const FLARE_AT = 0.85

export const micColors: Readonly<Record<MicId, string>> = { mic1: "#38bdf8", mic2: "#ff4fa3" }

const ratingColors: Readonly<Record<string, string>> = {
  "Perfect!": "#ffd60a",
  Great: "#34d399",
  Good: "#7dd3fc",
  "Keep going": "#f5f5f5"
}

const GOLD = "#ffd60a"
const FONT = "Inter, ui-sans-serif, system-ui, sans-serif"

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

/** What the stage remembers from frame to frame. */
interface StageMemory {
  readonly sparks: Sparks
  /** How much of each note was hit at the last frame, to throw sparks as it grows. */
  readonly hits: Map<number, number>
  /** Notes that have flared. */
  readonly flared: Set<number>
  /** Each mic's latest rating and when (in clock seconds) it came. */
  readonly ratings: Map<MicId, { readonly text: string; readonly at: number }>
  /** Word widths, by font and text. */
  readonly widths: Map<string, number>
}

const newMemory = (): StageMemory => ({
  sparks: new Sparks(),
  hits: new Map(),
  flared: new Set(),
  ratings: new Map(),
  widths: new Map()
})

const capsule = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) => {
  const r = Math.max(0, Math.min(h / 2, w / 2))
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

/** The note being sung at `seconds` among `indexes`, if any. */
const noteSungAt = (chart: Chart, indexes: ReadonlyArray<number>, seconds: number) => {
  for (const index of indexes) {
    const note = chart.notes[index]
    if (note !== undefined && note.startSeconds <= seconds && seconds < note.endSeconds) return note
  }
  return undefined
}

/** One frame's measures, in device pixels. */
interface Frame {
  readonly ctx: CanvasRenderingContext2D
  readonly take: TakeScoring
  readonly now: number
  readonly window: StageWindow
  readonly width: number
  readonly height: number
  /** Seconds on the performance clock, for what pulses and shimmers. */
  readonly clock: number
  readonly noteHeight: number
  readonly singX: number
  readonly laneTop: number
  readonly laneBottom: number
  readonly ribbonTop: number
  readonly xOf: (seconds: number) => number
  readonly yOf: (place: number) => number
}

const drawLanes = (f: Frame) => {
  const { ctx, take, width } = f
  const { top, bottom } = take.lanes
  const span = Math.max(1, top - bottom)
  ctx.font = `600 ${Math.round(f.noteHeight * 0.55)}px ${FONT}`
  ctx.textBaseline = "middle"
  for (let lane = bottom; lane <= top; lane++) {
    const y = Math.round(f.yOf((top - lane) / span)) + 0.5
    const octave = ((lane % 12) + 12) % 12 === 0
    ctx.strokeStyle = octave ? "rgba(255, 255, 255, 0.10)" : "rgba(255, 255, 255, 0.035)"
    ctx.lineWidth = octave ? 1.5 : 1
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(width, y)
    ctx.stroke()
    if (octave) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.28)"
      ctx.fillText(noteName(lane), f.noteHeight * 0.4, y - f.noteHeight * 0.45)
    }
  }
}

const drawBackdrop = (f: Frame) => {
  const { ctx, height, singX } = f
  // What's been sung sinks into the dark.
  const past = ctx.createLinearGradient(0, 0, singX, 0)
  past.addColorStop(0, "rgba(5, 5, 12, 0.55)")
  past.addColorStop(1, "rgba(5, 5, 12, 0)")
  ctx.fillStyle = past
  ctx.fillRect(0, 0, singX, height)
  // Each phrase starts at a faint divider.
  ctx.save()
  ctx.setLineDash([f.noteHeight * 0.25, f.noteHeight * 0.35])
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)"
  ctx.lineWidth = 1.5
  for (const start of lineStartsInWindow(f.take.chart, f.window)) {
    const x = Math.round(f.xOf(start)) + 0.5
    ctx.beginPath()
    ctx.moveTo(x, f.laneTop - f.noteHeight)
    ctx.lineTo(x, f.ribbonTop)
    ctx.stroke()
  }
  ctx.restore()
}

const drawBeads = (f: Frame) => {
  const { ctx, now } = f
  const y = (f.laneTop + f.laneBottom) / 2
  const r = f.noteHeight * 1.15
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"
  ctx.font = `900 ${Math.round(r * 1.1)}px ${FONT}`
  for (const bead of beadsInWindow(f.take.chart, f.window)) {
    const x = f.xOf(bead.atSeconds)
    const age = now - bead.atSeconds
    if (age < 0) {
      ctx.fillStyle = "rgba(255, 214, 10, 0.16)"
      ctx.strokeStyle = GOLD
      ctx.lineWidth = Math.max(2, r * 0.12)
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = GOLD
      ctx.fillText(String(bead.count), x, y + r * 0.05)
    } else if (age < 0.5) {
      // It bursts as it reaches the sing line.
      const t = age / 0.5
      ctx.strokeStyle = `rgba(255, 214, 10, ${(1 - t).toFixed(3)})`
      ctx.lineWidth = Math.max(2, r * 0.2 * (1 - t))
      ctx.beginPath()
      ctx.arc(f.singX, y, r * (1 + t * 2.5), 0, Math.PI * 2)
      ctx.stroke()
    }
  }
  ctx.textAlign = "start"
}

const drawNotes = (f: Frame, indexes: ReadonlyArray<number>, memory: StageMemory) => {
  const { ctx, take, now, noteHeight: h, clock } = f
  for (const index of indexes) {
    const note = take.chart.notes[index]
    if (note === undefined) continue
    const place = take.lanes.place(note.midi)
    const hue = hueOfPlace(place)
    const golden = isGolden(note)
    const x = f.xOf(note.startSeconds)
    const w = Math.max(h, f.xOf(note.endSeconds) - x)
    const y = f.yOf(place) - h / 2
    const sounding = note.startSeconds <= now && now < note.endSeconds
    const over = note.endSeconds <= now
    const hit = take.noteHit(index)

    ctx.save()
    ctx.globalAlpha = over && hit < 0.05 ? 0.45 : 1
    // The glass.
    capsule(ctx, x, y, w, h)
    ctx.fillStyle = golden ? "rgba(255, 214, 10, 0.24)" : `hsla(${hue}, 85%, 60%, ${sounding ? 0.38 : 0.26})`
    if (sounding) {
      ctx.shadowColor = golden ? GOLD : `hsl(${hue}, 95%, 65%)`
      ctx.shadowBlur = h * 1.2
    }
    ctx.fill()
    ctx.shadowBlur = 0
    ctx.lineWidth = Math.max(2, h * (sounding ? 0.13 : 0.09))
    ctx.strokeStyle = sounding
      ? "rgba(255, 255, 255, 0.95)"
      : golden
        ? "rgba(255, 214, 10, 0.95)"
        : `hsla(${hue}, 95%, 75%, 0.9)`
    ctx.stroke()

    // The light it fills with as it is hit.
    capsule(ctx, x, y, w, h)
    ctx.clip()
    if (hit > 0) {
      const fill = ctx.createLinearGradient(0, y, 0, y + h)
      fill.addColorStop(0, golden ? "#fff3b0" : `hsl(${hue}, 100%, 82%)`)
      fill.addColorStop(0.5, golden ? GOLD : `hsl(${hue}, 95%, 62%)`)
      fill.addColorStop(1, golden ? "#f59e0b" : `hsl(${hue}, 90%, 48%)`)
      ctx.fillStyle = fill
      ctx.fillRect(x, y, w * hit, h)
    }
    // Golden notes shimmer.
    if (golden) {
      const sweep = x + (((clock * 0.7) % 1.6) - 0.3) * w
      const shine = ctx.createLinearGradient(sweep - h, 0, sweep + h, 0)
      shine.addColorStop(0, "rgba(255, 255, 255, 0)")
      shine.addColorStop(0.5, "rgba(255, 255, 255, 0.45)")
      shine.addColorStop(1, "rgba(255, 255, 255, 0)")
      ctx.fillStyle = shine
      ctx.fillRect(x, y, w, h)
    }
    ctx.restore()

    // Sparks off the sing line while it's being hit, and a flare once it's nailed.
    const before = memory.hits.get(index) ?? 0
    if (hit > before && now >= note.startSeconds - 0.1 && now <= note.endSeconds + 0.4) {
      const sparkX = Math.min(f.singX, x + w)
      memory.sparks.burst(sparkX, y + h / 2, golden ? 4 : 2, h, golden ? 48 : hue)
      if (hit >= FLARE_AT && !memory.flared.has(index)) {
        memory.flared.add(index)
        memory.sparks.burst(sparkX, y + h / 2, golden ? 30 : 16, h, golden ? 48 : hue)
      }
    }
    memory.hits.set(index, hit)
  }
}

const drawSingLine = (f: Frame) => {
  const { ctx, singX, noteHeight: h } = f
  const top = f.laneTop - h * 1.2
  const bottom = f.ribbonTop - h * 0.2
  const beam = ctx.createLinearGradient(singX - h * 1.5, 0, singX + h * 1.5, 0)
  beam.addColorStop(0, "rgba(255, 255, 255, 0)")
  beam.addColorStop(0.5, `rgba(255, 255, 255, ${(0.1 + 0.04 * Math.sin(f.clock * 4)).toFixed(3)})`)
  beam.addColorStop(1, "rgba(255, 255, 255, 0)")
  ctx.fillStyle = beam
  ctx.fillRect(singX - h * 1.5, top, h * 3, bottom - top)
  ctx.strokeStyle = "rgba(255, 255, 255, 0.75)"
  ctx.lineWidth = Math.max(2, h * 0.08)
  ctx.beginPath()
  ctx.moveTo(singX, top)
  ctx.lineTo(singX, bottom)
  ctx.stroke()
  // A notch at each end.
  ctx.fillStyle = "rgba(255, 255, 255, 0.9)"
  for (const [y, dir] of [
    [top, 1],
    [bottom, -1]
  ] as const) {
    ctx.beginPath()
    ctx.moveTo(singX - h * 0.4, y)
    ctx.lineTo(singX + h * 0.4, y)
    ctx.lineTo(singX, y + dir * h * 0.45)
    ctx.closePath()
    ctx.fill()
  }
}

const drawComet = (f: Frame, part: MicPart, indexes: ReadonlyArray<number>) => {
  const { ctx, take, now, noteHeight: h } = f
  const color = micColors[part.mic]
  const trace = part.trace
  const trail = ctx.createLinearGradient(0, 0, f.singX, 0)
  trail.addColorStop(0, "rgba(255, 255, 255, 0)")
  trail.addColorStop(1, color)
  ctx.save()
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  ctx.strokeStyle = trail
  ctx.lineWidth = Math.max(3, h * 0.3)
  ctx.shadowColor = color
  ctx.shadowBlur = h * 0.6
  ctx.beginPath()
  let drawing = false
  let last = Number.NEGATIVE_INFINITY
  let head: { x: number; y: number; at: number; midi: number } | undefined
  for (let i = 0; i < trace.length; i++) {
    const at = take.placedAt(part, trace.secondsAt(i))
    const midi = trace.midiAt(i)
    if (at < f.window.from || at > now || !Number.isFinite(midi)) {
      drawing = false
      continue
    }
    const near = part.scorer.noteNear(at) ?? midi
    const x = f.xOf(at)
    const y = f.yOf(take.lanes.placeSung(midi, near))
    if (drawing && at - last <= TRACE_GAP_SECONDS) ctx.lineTo(x, y)
    else ctx.moveTo(x, y)
    drawing = true
    last = at
    head = { x, y, at, midi }
  }
  ctx.stroke()
  ctx.restore()

  if (head === undefined || now - head.at > ORB_SECONDS) return
  // The orb rides the sing line, where the singer is now; the trail catches up to it.
  const orb = { x: f.singX, y: head.y }
  ctx.save()
  ctx.strokeStyle = color
  ctx.lineCap = "round"
  ctx.lineWidth = Math.max(3, h * 0.3)
  ctx.beginPath()
  ctx.moveTo(head.x, head.y)
  ctx.lineTo(orb.x, orb.y)
  ctx.stroke()
  ctx.restore()
  const note = noteSungAt(take.chart, indexes, head.at)
  const onPitch = note !== undefined && semitonesOff(head.midi, note.midi) <= ON_PITCH_SEMITONES
  const pulse = 1 + 0.1 * Math.sin(f.clock * 14)
  const radius = h * (onPitch ? 1.5 : 1) * pulse
  const glow = ctx.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, radius)
  glow.addColorStop(0, "rgba(255, 255, 255, 1)")
  glow.addColorStop(0.3, color)
  glow.addColorStop(1, "rgba(0, 0, 0, 0)")
  ctx.fillStyle = glow
  ctx.beginPath()
  ctx.arc(orb.x, orb.y, radius, 0, Math.PI * 2)
  ctx.fill()
  if (onPitch) {
    ctx.strokeStyle = "rgba(255, 255, 255, 0.8)"
    ctx.lineWidth = Math.max(2, h * 0.08)
    ctx.beginPath()
    ctx.arc(orb.x, orb.y, h * (0.85 + 0.25 * ((f.clock * 3) % 1)), 0, Math.PI * 2)
    ctx.stroke()
  }
}

const drawSparks = (f: Frame, sparks: Sparks) => {
  const { ctx, noteHeight: h } = f
  ctx.save()
  ctx.globalCompositeOperation = "lighter"
  for (const spark of sparks.all) {
    const life = spark.life / spark.lifespan
    ctx.fillStyle = `hsla(${spark.hue}, 100%, ${60 + life * 25}%, ${life.toFixed(3)})`
    ctx.beginPath()
    ctx.arc(spark.x, spark.y, h * 0.09 * (0.4 + life), 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

const drawWords = (f: Frame, memory: StageMemory) => {
  const { ctx, now } = f
  const words = wordsInWindow(f.take.chart, f.window)
  if (words.length === 0) return
  const size = Math.round((f.height - f.ribbonTop) * 0.42)
  const font = `800 ${size}px ${FONT}`
  ctx.font = font
  const widths = words.map((word) => {
    const key = `${size}|${word.text}`
    const known = memory.widths.get(key)
    if (known !== undefined) return known
    const measured = ctx.measureText(word.text).width
    memory.widths.set(key, measured)
    return measured
  })
  const xs = layoutWords(
    words.map((word) => f.xOf(word.startSeconds)),
    widths,
    size * 0.35
  )
  const baseline = f.ribbonTop + (f.height - f.ribbonTop) * 0.62
  ctx.textBaseline = "alphabetic"
  words.forEach((word, i) => {
    const x = xs[i] ?? 0
    const sung = now >= word.endSeconds
    const singing = !sung && now >= word.startSeconds
    ctx.save()
    if (singing) {
      ctx.fillStyle = GOLD
      ctx.shadowColor = GOLD
      ctx.shadowBlur = size * 0.6
      ctx.fillText(word.text, x, baseline - size * 0.12)
    } else {
      ctx.fillStyle = sung ? "rgba(255, 255, 255, 0.3)" : "rgba(255, 255, 255, 0.82)"
      ctx.fillText(word.text, x, baseline)
    }
    ctx.restore()
    // A tick from the word up to the moment it starts.
    const tickX = f.xOf(word.startSeconds)
    if (Math.abs(tickX - x) < 1) {
      ctx.fillStyle = singing ? GOLD : "rgba(255, 255, 255, 0.25)"
      ctx.fillRect(Math.round(tickX), f.ribbonTop, 2, size * 0.25)
    }
  })
}

const drawRatings = (f: Frame, memory: StageMemory) => {
  const { ctx, noteHeight: h } = f
  let row = 0
  for (const part of f.take.parts) {
    const rating = memory.ratings.get(part.mic)
    if (rating === undefined) continue
    const age = f.clock - rating.at
    if (age < 0 || age > RATING_SECONDS) continue
    const t = age / RATING_SECONDS
    const pop = t < 0.12 ? 0.6 + (t / 0.12) * 0.5 : 1.1 - Math.min(0.1, (t - 0.12) * 0.5)
    const size = Math.round(h * 1.5 * pop)
    ctx.save()
    ctx.globalAlpha = t < 0.7 ? 1 : 1 - (t - 0.7) / 0.3
    ctx.font = `900 ${size}px ${FONT}`
    ctx.textAlign = "left"
    ctx.textBaseline = "middle"
    const color = ratingColors[rating.text] ?? "#ffffff"
    ctx.fillStyle = color
    ctx.shadowColor = color
    ctx.shadowBlur = h
    const label = f.take.parts.length > 1 ? `${part.mic === "mic1" ? "Mic 1" : "Mic 2"}: ${rating.text}` : rating.text
    ctx.fillText(label, f.singX + h * 1.2, f.laneTop + h * (1 + row * 1.8) - t * h * 2)
    ctx.restore()
    row++
  }
}

/** Draws one frame of `take` at song second `now` on a canvas `width` by `height` device pixels. */
const drawFrame = (
  ctx: CanvasRenderingContext2D,
  take: TakeScoring,
  now: number,
  width: number,
  height: number,
  clock: number,
  dt: number,
  memory: StageMemory
) => {
  ctx.clearRect(0, 0, width, height)
  const window = windowAt(now)
  const ribbonTop = height * 0.83
  const laneTop = height * 0.08
  const laneBottom = ribbonTop - height * 0.07
  const laneGap = (laneBottom - laneTop) / Math.max(1, take.lanes.count() - 1)
  const noteHeight = Math.max(10, Math.min(laneGap * 1.4, height * 0.075))
  const f: Frame = {
    ctx,
    take,
    now,
    window,
    width,
    height,
    clock,
    noteHeight,
    singX: SING_LINE * width,
    laneTop,
    laneBottom,
    ribbonTop,
    xOf: (seconds) => across(window, seconds) * width,
    yOf: (place) => laneTop + place * (laneBottom - laneTop)
  }
  const indexes = notesInWindow(take.chart, window)
  memory.sparks.step(dt, noteHeight)
  drawBackdrop(f)
  drawLanes(f)
  drawBeads(f)
  drawNotes(f, indexes, memory)
  drawSingLine(f)
  for (const part of take.parts) drawComet(f, part, indexes)
  drawSparks(f, memory.sparks)
  drawWords(f, memory)
  drawRatings(f, memory)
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
  let lastFrame: number | undefined
  let memory = newMemory()
  let memoryOf: TakeScoring | undefined
  const shownScores = new Map<MicId, number>()
  const shown = new WeakMap<HTMLElement, string>()
  const write = (element: HTMLElement | null, text: string) => {
    if (element === null || shown.get(element) === text) return
    shown.set(element, text)
    element.textContent = text
  }

  const tick = (performanceNow: number) => {
    frame = requestAnimationFrame(tick)
    const dt = lastFrame === undefined ? 0 : Math.min(0.1, Math.max(0, (performanceNow - lastFrame) / 1000))
    lastFrame = performanceNow
    const clock = performanceNow / 1000
    const canvas = node.querySelector("canvas")
    const take = takeNow()
    const position = positionAt(performanceNow)
    const drawing = take !== undefined && take.key === trackId ? take : undefined
    if (drawing !== memoryOf) {
      memory = newMemory()
      memoryOf = drawing
      shownScores.clear()
    }
    // The view adds the score rows once the mics are checked, and may redraw them.
    for (const row of findRows(node)) {
      const part = drawing?.part(row.mic)
      const target = part?.scorer.score() ?? 0
      const score = easeTowards(shownScores.get(row.mic) ?? 0, target, dt)
      shownScores.set(row.mic, score)
      write(row.score, formatScore(score))
      write(row.rating, part?.rating ?? "")
    }
    for (const part of drawing?.parts ?? []) {
      const seen = memory.ratings.get(part.mic)
      if (part.rating !== undefined && part.rating !== seen?.text) {
        memory.ratings.set(part.mic, { text: part.rating, at: clock })
      } else if (part.rating === undefined && seen !== undefined && clock - seen.at > RATING_SECONDS) {
        memory.ratings.delete(part.mic)
      }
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
    if (drawing === undefined) {
      ctx.clearRect(0, 0, width, height)
      return
    }
    // Counting in, the stage waits at the song's start.
    const seconds = position !== undefined && position.trackId === trackId ? position.seconds : 0
    drawFrame(ctx, drawing, seconds, width, height, clock, dt, memory)
  }

  return {
    update: (next: string) => {
      trackId = next
      if (frame === 0) frame = requestAnimationFrame(tick)
    },
    stop: () => cancelAnimationFrame(frame)
  }
}
