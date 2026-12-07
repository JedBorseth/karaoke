import type { Chart } from "@karaoke/dsp"

/*
 * Where things go on the TV's flat singing stage (`flatStage.ts` draws it).
 * The song streams from right to left past a fixed sing line: a note
 * reaches the line as it is sung, so the notes coming up are always in view
 * and the ones just sung trail off to the left with the singer's pitch
 * over them. The words ride under their notes, and a line after a long
 * rest is counted in by beads that roll up to the sing line.
 *
 * Pure, so it is tested without a canvas.
 */

/** Seconds of song shown behind the sing line, already sung. */
export const STAGE_PAST_SECONDS = 1.6
/** Seconds of song shown ahead of it, coming up. */
export const STAGE_AHEAD_SECONDS = 5.4
/** Where the sing line sits, as a fraction of the stage's width from its left edge. */
export const SING_LINE = STAGE_PAST_SECONDS / (STAGE_PAST_SECONDS + STAGE_AHEAD_SECONDS)
/** A line that starts this long after the one before is counted in. */
export const COUNT_IN_REST_SECONDS = 4
/** Beads in a count-in, one a second. */
export const COUNT_IN_BEADS = 3

/** The stretch of song on the stage at one moment, in song seconds. */
export interface StageWindow {
  readonly from: number
  readonly to: number
}

/** The stretch of song on the stage when the song is at `now`. */
export const windowAt = (now: number): StageWindow => ({
  from: now - STAGE_PAST_SECONDS,
  to: now + STAGE_AHEAD_SECONDS
})

/** Where song second `seconds` is across the stage: 0 at its left edge, 1 at its right. */
export const across = (window: StageWindow, seconds: number): number =>
  (seconds - window.from) / (window.to - window.from)

/** The indexes of the chart's notes at least partly on the stage. */
export const notesInWindow = (chart: Chart, window: StageWindow): ReadonlyArray<number> => {
  const indexes: Array<number> = []
  for (let index = 0; index < chart.notes.length; index++) {
    const note = chart.notes[index]
    if (note === undefined) continue
    // Sorted by start: nothing after this is on the stage yet.
    if (note.startSeconds >= window.to) break
    if (note.endSeconds > window.from) indexes.push(index)
  }
  return indexes
}

/** A word on the stage: its text, when it is sung, and where its line is in the chart. */
export interface StageWord {
  readonly text: string
  readonly startSeconds: number
  readonly endSeconds: number
  readonly line: number
}

/** The chart's words at least partly on the stage, in the order they are sung. */
export const wordsInWindow = (chart: Chart, window: StageWindow): ReadonlyArray<StageWord> => {
  const words: Array<StageWord> = []
  chart.lines.forEach((line, lineIndex) => {
    if (line.endSeconds <= window.from || line.startSeconds >= window.to) return
    for (const word of line.words) {
      if (word.endSeconds > window.from && word.startSeconds < window.to) {
        words.push({ text: word.text, startSeconds: word.startSeconds, endSeconds: word.endSeconds, line: lineIndex })
      }
    }
  })
  return words
}

/**
 * Where to write each word along the stage: under the moment it starts,
 * unless the word before it would still be in the way, when it moves right
 * just far enough to clear it. `starts` are the words' left edges as they
 * are timed and `widths` their widths, in the same units, in sung order.
 */
export const layoutWords = (
  starts: ReadonlyArray<number>,
  widths: ReadonlyArray<number>,
  gap: number
): ReadonlyArray<number> => {
  const placed: Array<number> = []
  let clear = Number.NEGATIVE_INFINITY
  starts.forEach((start, i) => {
    const x = Math.max(start, clear)
    placed.push(x)
    clear = x + (widths[i] ?? 0) + gap
  })
  return placed
}

/** A count-in bead: the song second it reaches the sing line, and the number on it (3, 2, 1). */
export interface Bead {
  readonly atSeconds: number
  readonly count: number
}

/**
 * The count-in beads on the stage: one a second before each line that
 * follows a rest of `COUNT_IN_REST_SECONDS` or more (the song's start
 * counts as a rest), counting down to its first word.
 */
export const beadsInWindow = (chart: Chart, window: StageWindow): ReadonlyArray<Bead> => {
  const beads: Array<Bead> = []
  chart.lines.forEach((line, index) => {
    const restFrom = chart.lines[index - 1]?.endSeconds ?? 0
    if (line.startSeconds - restFrom < COUNT_IN_REST_SECONDS) return
    for (let count = COUNT_IN_BEADS; count >= 1; count--) {
      const atSeconds = line.startSeconds - count
      if (atSeconds > window.from && atSeconds < window.to) beads.push({ atSeconds, count })
    }
  })
  return beads
}

/** The start of each of the chart's lines on the stage, where a phrase divider is drawn. */
export const lineStartsInWindow = (chart: Chart, window: StageWindow): ReadonlyArray<number> =>
  chart.lines.map((line) => line.startSeconds).filter((start) => start > window.from && start < window.to)

/** A spark thrown off a note as it is hit, in the stage's pixels. */
export interface Spark {
  x: number
  y: number
  vx: number
  vy: number
  /** Seconds it has left, and had to begin with. */
  life: number
  readonly lifespan: number
  readonly hue: number
}

/** Pixels a second, per pixel of note height, that sparks fall. */
const SPARK_GRAVITY = 22
/** Sparks kept at most; the oldest go first. */
export const MAX_SPARKS = 400

/**
 * The sparks flying on the stage. `random` is injected so the motion can be
 * tested; the stage passes `Math.random`.
 */
export class Sparks {
  private readonly flying: Array<Spark> = []
  private readonly random: () => number

  constructor(random: () => number = Math.random) {
    this.random = random
  }

  get all(): ReadonlyArray<Spark> {
    return this.flying
  }

  /** Throws `count` sparks from (`x`, `y`), mostly back along the stage and up, sized to a note `size` tall. */
  burst(x: number, y: number, count: number, size: number, hue: number): void {
    for (let i = 0; i < count; i++) {
      const angle = Math.PI * (0.55 + this.random() * 0.9)
      const speed = size * (3 + this.random() * 9)
      const lifespan = 0.35 + this.random() * 0.45
      this.flying.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: -Math.abs(Math.sin(angle)) * speed,
        life: lifespan,
        lifespan,
        hue
      })
    }
    if (this.flying.length > MAX_SPARKS) this.flying.splice(0, this.flying.length - MAX_SPARKS)
  }

  /** Moves every spark on by `dt` seconds, with gravity scaled to a note `size` tall, and drops the spent ones. */
  step(dt: number, size: number): void {
    let kept = 0
    for (const spark of this.flying) {
      spark.life -= dt
      if (spark.life <= 0) continue
      spark.vy += SPARK_GRAVITY * size * dt
      spark.x += spark.vx * dt
      spark.y += spark.vy * dt
      this.flying[kept++] = spark
    }
    this.flying.length = kept
  }

  clear(): void {
    this.flying.length = 0
  }
}

/**
 * The hue a note is drawn in, by where it sits from the top lane (0) to the
 * bottom one (1): high notes cool cyan, low ones warm magenta.
 */
export const hueOfPlace = (place: number): number => {
  const clamped = Number.isFinite(place) ? Math.min(1, Math.max(0, place)) : 0.5
  return 190 + clamped * 130
}

/**
 * A number that eases towards its target each frame, so a score counts up
 * rather than jumping. `rate` is the share of the way it closes per second.
 */
export const easeTowards = (shown: number, target: number, dt: number, rate = 6): number => {
  if (!Number.isFinite(shown) || Math.abs(target - shown) < 0.5) return target
  return shown + (target - shown) * Math.min(1, dt * rate)
}
