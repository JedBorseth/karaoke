// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * A song's karaoke chart: the notes the recording sang, and its lyrics
 * timed word by word. The server makes it from the isolated vocal stem
 * (`pitch.ts` follows the stem's pitch, note by note) and the timed lyrics;
 * the stage draws it (`stage.ts`) and the singer is scored against it
 * (`scoring.ts`).
 *
 * The shapes are structural on purpose: a chart sent over the API, with
 * whatever else it carries (an id, a version), can be used as is.
 */

/** A sung note. `midi` is a fractional MIDI note number: A4 is 69. */
export interface Note {
  readonly startSeconds: number
  readonly endSeconds: number
  readonly midi: number
}

export interface Word {
  readonly startSeconds: number
  readonly endSeconds: number
  readonly text: string
}

export interface Line {
  readonly startSeconds: number
  readonly endSeconds: number
  readonly words: ReadonlyArray<Word>
}

export interface Chart {
  /** How far the recording sits from concert pitch, in semitones. */
  readonly tuning: number
  /** The song's range: its lowest and highest notes, in MIDI notes. */
  readonly low: number
  readonly high: number
  /** Sung in order, by `startSeconds`. */
  readonly notes: ReadonlyArray<Note>
  readonly lines: ReadonlyArray<Line>
}

/** Notes at least this long are golden: worth double, drawn in gold. */
export const GOLDEN_SECONDS = 1.2

export const isGolden = (note: Note): boolean => note.endSeconds - note.startSeconds >= GOLDEN_SECONDS

/** A line as it is read: its words, separated by spaces. */
export const textOf = (line: Line): string => line.words.map((word) => word.text).join(" ")

/**
 * The chart in another key: every note moved by `semitones` (positive up,
 * negative down), as when the backing track is pitch-shifted for a singer.
 * The song's range moves with the notes; the recording's `tuning` stays
 * unchanged so a shift by whole semitones preserves its offset from concert
 * pitch and keeps notes aligned with the stage's lanes.
 */
export const transposeSemitones = (chart: Chart, semitones: number): Chart => ({
  ...chart,
  low: chart.low + semitones,
  high: chart.high + semitones,
  notes: chart.notes.map((note) => ({ ...note, midi: note.midi + semitones }))
})
