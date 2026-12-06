import type { Chart, LyricLine } from "@karaoke/api"
import { Schema } from "effect"

/*
 * Timed lyrics as the TV sings them: every sung line with its words, and
 * each word with when its wipe starts and ends. The song's chart times each
 * word against the singing in its vocals (`chartLines`). Without one (no
 * backing track, or not yet), LRCLIB's lines are used as they are: it
 * mostly times lines, not words, so a line without word times spreads its
 * words over the time it's sung, longer words taking longer. Breaks (empty
 * lines) aren't rows: they only end the line before them.
 */

export const TimedWord = Schema.Struct({
  text: Schema.String,
  startSeconds: Schema.Number,
  endSeconds: Schema.Number
})
export type TimedWord = typeof TimedWord.Type

export const TimedLine = Schema.Struct({
  startSeconds: Schema.Number,
  /** When the next line, or break, starts. */
  endSeconds: Schema.Number,
  words: Schema.Array(TimedWord)
})
export type TimedLine = typeof TimedLine.Type

/** A line lights up this early, so it is bright by the time it is sung. */
export const lineLeadSeconds = 0.15

/** The longest a guessed word lasts, so a short line before a long gap doesn't crawl. */
export const maxGuessedWordSeconds = 0.8

/** A guessed line finishes before the next one starts, leaving a breath. */
export const guessedLineShare = 0.9

/** How long the last line lasts when the song's length is unknown. */
const lastLineSeconds = 6

const guessWords = (text: string, startSeconds: number, endSeconds: number): ReadonlyArray<TimedWord> => {
  const texts = text.split(/\s+/).filter((word) => word !== "")
  // Longer words take longer: weigh each by its letters plus one.
  const weights = texts.map((word) => word.length + 1)
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const span = Math.max(
    0,
    Math.min((endSeconds - startSeconds) * guessedLineShare, texts.length * maxGuessedWordSeconds)
  )
  let at = startSeconds
  return texts.map((word, i) => {
    const length = total === 0 ? 0 : (span * (weights[i] ?? 0)) / total
    const timed = { text: word, startSeconds: at, endSeconds: at + length }
    at += length
    return timed
  })
}

const givenWords = (line: LyricLine, endSeconds: number): ReadonlyArray<TimedWord> => {
  const words = line.words.filter((word) => word.text.trim() !== "")
  return words.map((word, i) => {
    const next = words[i + 1]
    const end =
      next === undefined ? Math.min(endSeconds, word.startSeconds + maxGuessedWordSeconds * 2) : next.startSeconds
    return { text: word.text.trim(), startSeconds: word.startSeconds, endSeconds: Math.max(word.startSeconds, end) }
  })
}

/**
 * The sung lines of `lines`, each with its words timed. `durationSeconds`
 * ends the last line; without it the last line gets a few seconds.
 */
export const timedLines = (lines: ReadonlyArray<LyricLine>, durationSeconds?: number): ReadonlyArray<TimedLine> =>
  lines.flatMap((line, index) => {
    if (line.text.trim() === "") return []
    const next = lines[index + 1]
    const endSeconds = Math.max(
      line.startSeconds,
      next?.startSeconds ?? durationSeconds ?? line.startSeconds + lastLineSeconds
    )
    const words =
      line.words.length > 0 ? givenWords(line, endSeconds) : guessWords(line.text, line.startSeconds, endSeconds)
    return words.length === 0 ? [] : [{ startSeconds: line.startSeconds, endSeconds, words }]
  })

/** A charted line stays lit this long after its last word, unless the next line starts first. */
export const chartedLineLingerSeconds = 0.4

/**
 * The chart's lines, with the words timed as the vocals sing them. Each line
 * ends a moment after its last word, so a long gap after it shows the next
 * line coming up rather than holding a finished one.
 */
export const chartLines = (chart: Chart): ReadonlyArray<TimedLine> =>
  chart.lines.flatMap((line, index) => {
    if (line.words.length === 0) return []
    const next = chart.lines[index + 1]
    const endSeconds = Math.max(
      line.endSeconds,
      Math.min(line.endSeconds + chartedLineLingerSeconds, next?.startSeconds ?? Number.POSITIVE_INFINITY)
    )
    return [
      {
        startSeconds: line.startSeconds,
        endSeconds,
        words: line.words
      }
    ]
  })

/** Where the singing is among the lines. */
export interface LyricCursor {
  /** The line to hold at the reading position: the one being sung, or the next one during a gap. */
  readonly index: number
  /** Whether that line is being sung now, rather than coming up. */
  readonly singing: boolean
}

/** Where `seconds` falls among `lines` (sorted by start, as LRC gives them). */
export const lyricCursor = (lines: ReadonlyArray<TimedLine>, seconds: number): LyricCursor => {
  const at = seconds + lineLeadSeconds
  // The last line that has started.
  let low = 0
  let high = lines.length - 1
  let started = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if ((lines[mid]?.startSeconds ?? Number.POSITIVE_INFINITY) <= at) {
      started = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (started === -1) return { index: 0, singing: false }
  const line = lines[started]
  if (line !== undefined && at < line.endSeconds) return { index: started, singing: true }
  // In a gap: wait on the next line, or stay on the last one when the song is over.
  return started + 1 < lines.length ? { index: started + 1, singing: false } : { index: started, singing: false }
}

/** How much of a word's wipe is done at `seconds`, from 0 to 1. */
export const wordProgress = (word: TimedWord, seconds: number): number => {
  if (seconds <= word.startSeconds) return 0
  if (seconds >= word.endSeconds) return 1
  return (seconds - word.startSeconds) / (word.endSeconds - word.startSeconds)
}

export type LineState = "past" | "active" | "next"

/** Whether a line has been sung, is being sung, or is still to come at `seconds`. */
export const lineState = (line: TimedLine, seconds: number): LineState => {
  const at = seconds + lineLeadSeconds
  if (at < line.startSeconds) return "next"
  return at < line.endSeconds ? "active" : "past"
}
