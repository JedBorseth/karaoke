// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * Scoring the singer against the song's chart.
 *
 * The mic gives a reading of the singer's pitch about thirty times a
 * second. Each reading is placed on the song's timeline by the clock that
 * heard it, less the time the reading spent on its way (`lag`), which
 * nobody measures: a buffer here, a network hop there. The scorer tries
 * every lag up to 0.7 s now and then, keeps the one the singing fits the
 * notes best at, and scores everything again when it moves. A reading
 * inside a note is judged by how many cents it is off the note, in whichever
 * octave is nearest (anyone may sing a part an octave up or down): within
 * `FULL_CREDIT_CENTS` it counts in full, and its credit falls away to
 * nothing a semitone off. Singing in tune scores; singing near the tune
 * scores a little; singing a semitone or more out scores nothing.
 *
 * A note's hit is how much of it was sung times how in tune that singing
 * was. Singing three quarters of a note's length counts as all of it, since
 * consonants and breaths take the rest; how in tune is the readings' mean
 * credit, so a note sung throughout but a quarter tone sharp earns only part
 * of it, however long it is held. Each note is worth its length, golden
 * notes twice, and the whole song 10 000.
 */

import { type Chart, isGolden } from "./chart.ts"
import type { MicSample } from "./listen.ts"
import { centsOff } from "./pitch.ts"

/** The mic's readings a second. */
const READINGS_PER_SECOND = 1000 / 30
/** A note sung for this share of its length counts as sung throughout. */
const FULL_SHARE = 0.75
/**
 * Within this many cents of a note a reading counts in full: room for a
 * singer's vibrato and drift, and for the chart's own error.
 */
const FULL_CREDIT_CENTS = 35
/** From `FULL_CREDIT_CENTS` the credit falls in a line to nothing this far off: a semitone. */
const NO_CREDIT_CENTS = 100
/** The lag first assumed: the mic's buffer, and the network if there is one. */
const FIRST_LAG = 0.2
const MAX_LAG = 0.7
const LAG_STEP = 0.02
/** The singing the lag is fitted on: the last this many seconds of it. */
const FIT_WINDOW = 20
/** How often the lag is fitted again, in song seconds. */
const FIT_EVERY = 2
/** A lag that fits only this much better is not worth moving to. */
const FIT_MARGIN = 1.1
/** Fitting needs at least this much credit to go on. */
const FIT_MIN_CREDIT = 12
/** Readings a line needs on its notes before it is rated, in tune or not. */
const RATED_READINGS = 5
/** Readings needed before the singer counts as having sung. */
const SANG_READINGS = 45
/** How long a line's rating shows, in song seconds. */
const RATING_SECONDS = 1.6
/** A sung pitch shows on the lanes this long after it was heard. */
const SUNG_SHOWS_FOR = 0.3
/** Voiced readings kept before the buffers of them grow. */
const HEARD_ROOM = 1024

/**
 * One reading from the mic, as it reaches the scorer: how long before now
 * it was heard, in milliseconds, and the singer's pitch as a fractional
 * MIDI note, or null when none was clear. Also accepts a 3-tuple `MicSample`
 * (`[msAgo, midi, level]`) from `makeBatch().take()`.
 */
export type MicReading = readonly [msAgo: number, midi: number | null] | MicSample

/** How a line just sung was sung. */
export type LineRating = "Perfect!" | "Great" | "Good" | "Keep going"

/** How a whole song was sung, as the results say it. */
export type ScoreWord = "Superstar" | "Rock star" | "Natural" | "Getting there" | "Brave effort"

/** Optional configuration when creating a `Scorer`. */
export interface ScorerOptions {
  /** Key shift in semitones applied to the chart's target notes (default `0`). */
  readonly transposeSemitones?: number
}

/** A song's result. */
export interface Summary {
  /** Out of 10 000 for the whole song. */
  readonly score: number
  readonly word: ScoreWord
  readonly perfectLines: number
  readonly lines: number
}

interface NoteScore {
  readonly start: number
  readonly end: number
  readonly midi: number
  /** The note's length, twice over for a golden note. */
  readonly weight: number
  /** Readings heard in the note, and the credit they earned between them. */
  heard: number
  credit: number
}

/** A line's notes, by index, and whether its rating was given. */
interface LineScore {
  readonly end: number
  /** The notes whose middles fall in the line: `this.notes` from `first` up to `last`. */
  readonly first: number
  readonly last: number
  rated: boolean
}

/** How much of a note was hit, 0 to 1: how much of it was sung, times how in tune. */
const hit = (note: NoteScore): number => {
  if (note.heard === 0) return 0
  const expected = (note.end - note.start) * READINGS_PER_SECOND * FULL_SHARE
  const sung = Math.min(1, note.heard / Math.max(1, expected))
  return sung * (note.credit / note.heard)
}

/** How much of a note a reading earns, 0 to 1: all of it in tune, less the further off it is. */
export const creditFor = (sung: number, note: number): number => {
  const off = centsOff(sung, note)
  if (off <= FULL_CREDIT_CENTS) return 1
  if (off >= NO_CREDIT_CENTS) return 0
  return (NO_CREDIT_CENTS - off) / (NO_CREDIT_CENTS - FULL_CREDIT_CENTS)
}

/** The word for a score, as the results say it. */
export const wordFor = (score: number): ScoreWord => {
  if (score >= 9000) return "Superstar"
  if (score >= 7500) return "Rock star"
  if (score >= 6000) return "Natural"
  if (score >= 4000) return "Getting there"
  return "Brave effort"
}

/**
 * How well the singer sang one song. Feed it the mic's readings with
 * `hear` as the song plays, and ask it for the score, the latest sung pitch
 * and each line's rating as the stage draws.
 */
export class Scorer {
  private readonly notes: NoteScore[]
  private readonly lines: LineScore[]
  private readonly totalWeight: number
  /**
   * Every voiced reading: when it was heard by the clock that timed it
   * (before the lag is taken off), and its pitch. Two parallel typed arrays
   * rather than a list of pairs, since a lag that moves scores them all again.
   */
  private heardAt: Float64Array
  private heardMidi: Float64Array
  private heardCount = 0
  private readings = 0
  private lag = FIRST_LAG
  private nextFit = 0
  private activeRatingWord: LineRating | undefined
  private activeRatingUntil = Number.NEGATIVE_INFINITY
  private perfectLines = 0

  constructor(chart: Chart, options?: ScorerOptions) {
    const shift = options?.transposeSemitones ?? 0
    this.notes = chart.notes.map((note) => ({
      start: note.startSeconds,
      end: note.endSeconds,
      midi: note.midi + shift,
      weight: (note.endSeconds - note.startSeconds) * (isGolden(note) ? 2 : 1),
      heard: 0,
      credit: 0
    }))
    const middle = (note: NoteScore): number => (note.start + note.end) / 2
    this.lines = chart.lines.map((line) => {
      const first = this.notes.findIndex((note) => middle(note) >= line.startSeconds - 0.3)
      const from = first === -1 ? this.notes.length : first
      let last = from
      for (let index = this.notes.length - 1; index >= from; index--) {
        const note = this.notes[index]
        if (note !== undefined && middle(note) < line.endSeconds) {
          last = Math.max(index + 1, from)
          break
        }
      }
      return { end: line.endSeconds, first: from, last, rated: false }
    })
    let totalWeight = 0
    for (const note of this.notes) totalWeight += note.weight
    this.totalWeight = totalWeight
    this.heardAt = new Float64Array(HEARD_ROOM)
    this.heardMidi = new Float64Array(HEARD_ROOM)
  }

  /** How far the singer's readings are behind the song, in seconds. */
  get lagSeconds(): number {
    return this.lag
  }

  /** The last note that has started by `seconds`, or -1. */
  private noteStartingBy(seconds: number): number {
    let low = 0
    let high = this.notes.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((this.notes[middle]?.start ?? Number.POSITIVE_INFINITY) <= seconds) low = middle + 1
      else high = middle
    }
    return low - 1
  }

  /** The note sung at `seconds`, if any: its index, or -1. */
  private noteAt(seconds: number): number {
    const index = this.noteStartingBy(seconds)
    const note = this.notes[index]
    return note !== undefined && seconds < note.end ? index : -1
  }

  private credit(heardAt: number, midi: number): void {
    const index = this.noteAt(heardAt - this.lag)
    const note = this.notes[index]
    if (note === undefined) return
    note.heard++
    note.credit += creditFor(midi, note.midi)
  }

  /**
   * Readings from the mic, arriving now, when the song is at
   * `songSeconds`.
   */
  hear(songSeconds: number, readings: ReadonlyArray<MicReading>): void {
    for (let i = 0; i < readings.length; i++) {
      const reading = readings[i]
      if (reading === undefined) continue
      this.readings++
      const midi = reading[1]
      if (midi === null || Number.isNaN(midi)) continue
      const heardAt = songSeconds - reading[0] / 1000
      if (this.heardCount === this.heardAt.length) {
        const at = new Float64Array(this.heardAt.length * 2)
        at.set(this.heardAt)
        this.heardAt = at
        const pitches = new Float64Array(this.heardMidi.length * 2)
        pitches.set(this.heardMidi)
        this.heardMidi = pitches
      }
      this.heardAt[this.heardCount] = heardAt
      this.heardMidi[this.heardCount] = midi
      this.heardCount++
      this.credit(heardAt, midi)
    }
    if (songSeconds >= this.nextFit) {
      this.nextFit = songSeconds + FIT_EVERY
      this.fitLag(songSeconds)
    }
  }

  /** The credit the singing heard since `from` earns at `lag`. */
  private fit(lag: number, from: number): number {
    let sum = 0
    // Newest first, as far back as the window reaches.
    for (let i = this.heardCount - 1; i >= 0; i--) {
      const at = this.heardAt[i]
      const midi = this.heardMidi[i]
      if (at === undefined || midi === undefined || at < from) break
      const index = this.noteAt(at - lag)
      const note = this.notes[index]
      if (note !== undefined) sum += creditFor(midi, note.midi)
    }
    return sum
  }

  /** Move to the lag the recent singing fits best, and score it all again. */
  private fitLag(songSeconds: number): void {
    const from = songSeconds - FIT_WINDOW
    const current = this.fit(this.lag, from)
    const steps = Math.round(MAX_LAG / LAG_STEP)
    let bestLag = this.lag
    let best = current
    for (let step = 0; step <= steps; step++) {
      const lag = step * LAG_STEP
      const credit = this.fit(lag, from)
      if (credit > best) {
        bestLag = lag
        best = credit
      }
    }
    if (best < FIT_MIN_CREDIT || best <= current * FIT_MARGIN) return
    this.lag = bestLag
    for (const note of this.notes) {
      note.heard = 0
      note.credit = 0
    }
    for (let i = 0; i < this.heardCount; i++) {
      const at = this.heardAt[i]
      const midi = this.heardMidi[i]
      if (at !== undefined && midi !== undefined) this.credit(at, midi)
    }
  }

  /** How much of the chart's note `index` the singer hit, 0 to 1. */
  noteHit(index: number): number {
    const note = this.notes[index]
    return note === undefined ? 0 : hit(note)
  }

  /** The score so far, out of 10 000 for the whole song. */
  score(): number {
    if (this.totalWeight <= 0) return 0
    let earned = 0
    for (const note of this.notes) earned += note.weight * hit(note)
    return Math.round((10_000 * earned) / this.totalWeight)
  }

  /** Whether the singer sang enough of the song to be scored. */
  sang(): boolean {
    return this.readings >= SANG_READINGS && this.heardCount > 0
  }

  /** The singer's latest pitch, if heard in the last moment before `now`. */
  sungAt(now: number): number | undefined {
    if (this.heardCount === 0) return undefined
    const at = this.heardAt[this.heardCount - 1]
    const midi = this.heardMidi[this.heardCount - 1]
    if (at === undefined || midi === undefined) return undefined
    return now - (at - this.lag) <= SUNG_SHOWS_FOR ? midi : undefined
  }

  /** The note nearest `now`, to show a sung pitch in its octave. */
  noteNear(now: number): number | undefined {
    const after = this.noteStartingBy(now) + 1
    let nearest: number | undefined
    let distance = Number.POSITIVE_INFINITY
    const prev = this.notes[after - 1]
    if (prev !== undefined) {
      const toNote = Math.min(Math.abs(prev.start - now), Math.abs(prev.end - now))
      if (toNote < distance) {
        nearest = prev.midi
        distance = toNote
      }
    }
    const next = this.notes[after]
    if (next !== undefined) {
      const toNote = Math.min(Math.abs(next.start - now), Math.abs(next.end - now))
      if (toNote < distance) {
        nearest = next.midi
      }
    }
    return nearest
  }

  /**
   * The rating of the line just sung, while it shows: each line is rated
   * once, after its end and the singing's lag (its last readings are still
   * on the way), if the singer sang in it. A line nobody sang in is given
   * up on a second after its end.
   */
  rating(now: number): LineRating | undefined {
    for (let lineIndex = 0; lineIndex < this.lines.length; lineIndex++) {
      const line = this.lines[lineIndex]
      if (line === undefined || line.rated || now < line.end + this.lag + 0.15) continue
      const late = now > line.end + this.lag + 1
      let weight = 0
      let heard = 0
      for (let i = line.first; i < line.last; i++) {
        const note = this.notes[i]
        if (note === undefined) continue
        weight += note.weight
        heard += note.heard
      }
      const sung = heard >= RATED_READINGS
      if (!sung && !late) continue
      line.rated = true
      if (weight <= 0 || !sung || late) continue
      let earned = 0
      for (let i = line.first; i < line.last; i++) {
        const note = this.notes[i]
        if (note !== undefined) earned += note.weight * hit(note)
      }
      const share = earned / weight
      let word: LineRating
      if (share >= 0.85) {
        this.perfectLines++
        word = "Perfect!"
      } else if (share >= 0.65) {
        word = "Great"
      } else if (share >= 0.4) {
        word = "Good"
      } else {
        word = "Keep going"
      }
      this.activeRatingWord = word
      this.activeRatingUntil = now + RATING_SECONDS
    }
    return this.activeRatingWord !== undefined && now < this.activeRatingUntil ? this.activeRatingWord : undefined
  }

  summary(): Summary {
    const score = this.score()
    return {
      score,
      word: wordFor(score),
      perfectLines: this.perfectLines,
      lines: this.lines.length
    }
  }
}
