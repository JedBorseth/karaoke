// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * The stage the singer watches: the song's notes drawn as lanes scrolling
 * past a line, and the lyrics lit word by word. Pure functions of the chart
 * and the song's time, so that whatever draws (a canvas, an audio clock)
 * asks for the notes and lines at `now` each frame.
 */

import { type Chart, isGolden, textOf } from "./chart.ts"

/** Seconds of notes shown before the line where they are sung. */
export const PAST_SECONDS = 1.5
/** Seconds of notes shown after it, coming up. */
export const AHEAD_SECONDS = 5
/** Semitones of room above and below the song's range. */
const LANE_MARGIN = 2
/** A line coming after this long without singing gets a count-in. */
const COUNT_IN_GAP = 4
/** A line stays this long after its last word, so its end can be seen lit. */
const LINE_LINGER = 0.4
/** Characters a line holds at full size; longer lines shrink to fit. */
const FULL_SIZE_CHARS = 26

/**
 * Matches Rust `f64::round` (ties round away from zero rather than towards
 * `+Infinity`), so negative half-integers like `-0.5` round to `-1`.
 */
const roundHalfAway = (value: number): number => (value < 0 ? -Math.round(-value) : Math.round(value)) + 0

/** Count Unicode scalar values, matching Rust `str::chars().count()`. */
const codePointCount = (text: string): number => {
  let count = 0
  for (const _ of text) count++
  return count
}

/** A note on the stage: when it is sung, and where its lane is, 0 at the top to 1 at the bottom. */
export interface StageNote {
  /** The note's index in the chart, for the scorer's `noteHit`. */
  readonly index: number
  readonly start: number
  readonly end: number
  readonly lane: number
  readonly golden: boolean
}

/** The lines the stage shows: the one being sung (or about to be), lit word by word, and the one after. */
export interface StageLines {
  /** Index of the current line in the chart, if any is left. */
  readonly current: number | undefined
  /** The line after the current one, as it is read. */
  readonly nextText: string
  /** When the count-in ends: the first word of a line after a long gap. */
  readonly countInTo: number | undefined
  /** How much smaller than full size the current line is drawn. */
  readonly scale: number
}

/**
 * The lanes the song's notes are drawn on: the top and bottom lane, in
 * semitones from the recording's own tuning.
 */
export class Lanes {
  /** The top lane and the bottom one, in semitones from the recording's tuning. */
  readonly top: number
  readonly bottom: number
  private readonly tuning: number

  private constructor(top: number, bottom: number, tuning: number) {
    this.top = top
    this.bottom = bottom
    this.tuning = tuning
  }

  static of(chart: Chart): Lanes {
    const low = roundHalfAway(chart.low - chart.tuning) - LANE_MARGIN
    const high = roundHalfAway(chart.high - chart.tuning) + LANE_MARGIN
    // At least an octave and a half, so a narrow tune doesn't stretch.
    const middle = (low + high) / 2
    const half = Math.max((high - low) / 2, 9)
    return new Lanes(roundHalfAway(middle + half), roundHalfAway(middle - half), chart.tuning)
  }

  /** Lanes between the top and the bottom, both counted. */
  count(): number {
    return this.top - this.bottom + 1
  }

  /**
   * Where a pitch sits, 0 at the top lane to 1 at the bottom one. A pitch
   * outside the range moves by octaves into it.
   */
  place(midi: number): number {
    if (!Number.isFinite(midi)) return Number.NaN
    let lane = roundHalfAway(midi - this.tuning)
    while (lane > this.top) lane -= 12
    while (lane < this.bottom) lane += 12
    const span = Math.max(this.top - this.bottom, 1)
    return (this.top - Math.min(lane, this.top)) / span
  }

  /**
   * Where a sung pitch shows: placed like a note, but in the octave nearest
   * `near` (the note being sung), since anyone may sing a part an octave up
   * or down. Not rounded to a lane, so it moves smoothly.
   */
  placeSung(midi: number, near: number): number {
    const shifted = midi + 12 * roundHalfAway((near - midi) / 12)
    const span = Math.max(this.top - this.bottom, 1)
    return Math.min(1.05, Math.max(-0.05, (this.top - (shifted - this.tuning)) / span))
  }
}

/** The notes in view at `now`. */
export const notesInView = (chart: Chart, lanes: Lanes, now: number): StageNote[] => {
  const notes: StageNote[] = []
  const minEnd = now - PAST_SECONDS
  const maxStart = now + AHEAD_SECONDS
  for (let index = 0; index < chart.notes.length; index++) {
    const note = chart.notes[index]
    if (note !== undefined && note.endSeconds > minEnd && note.startSeconds < maxStart) {
      notes.push({
        index,
        start: note.startSeconds,
        end: note.endSeconds,
        lane: lanes.place(note.midi),
        golden: isGolden(note)
      })
    }
  }
  return notes
}

/** The lines to show at `now`. */
export const linesAt = (chart: Chart, now: number): StageLines => {
  // The line being sung, or the next one; a line stays a moment after its
  // last word so its end can be seen lit.
  let current = -1
  for (let i = 0; i < chart.lines.length; i++) {
    const candidate = chart.lines[i]
    if (candidate !== undefined && candidate.endSeconds + LINE_LINGER > now) {
      current = i
      break
    }
  }
  const line = chart.lines[current]
  if (line === undefined) return { current: undefined, nextText: "", countInTo: undefined, scale: 1 }

  const previousEnd = chart.lines[current - 1]?.endSeconds ?? 0
  const next = chart.lines[current + 1]
  const start = line.startSeconds
  const countInTo = start - previousEnd >= COUNT_IN_GAP && start > now ? start : undefined
  const chars = codePointCount(textOf(line))
  return {
    current,
    nextText: next === undefined ? "" : textOf(next),
    countInTo,
    scale: chars <= FULL_SIZE_CHARS ? 1 : Math.max(FULL_SIZE_CHARS / chars, 0.55)
  }
}
