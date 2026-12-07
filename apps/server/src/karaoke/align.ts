import type { LyricLine } from "@karaoke/api"
import { BLANK, LABELS, type Letters, WORD_GAP } from "./letters.ts"

/*
 * Lines the lyrics up with the singing (CTC forced alignment): the model
 * heard letters in the vocals (`letters.ts`), the lyrics say which letters
 * come in which order, and the likeliest path through the frames that spells
 * them out says when each word is sung.
 *
 * LRCLIB's line times are close but not exact: a song's copy runs early or
 * late by up to a second or so, and each line by a little more. So each line
 * is looked for in a window around its time, a little before it starts to a
 * little after the next line does, and the song's offset (the median of
 * where its lines were found against where LRCLIB put them) moves every
 * window before a second look. Inside a window, audio before and after the
 * line can be anything (a "star" state that takes whichever letter fits
 * best), so the line lands where its own letters are heard.
 *
 * A line the model is unsure of (it hears few of its letters) is left out:
 * the chart times it the old way, from LRCLIB's time moved by the offset.
 */

/** A line is looked for from this long before its time. */
export const SEARCH_BEFORE_SECONDS = 1.5
/** ...to this long after the next line's time. */
export const SEARCH_AFTER_SECONDS = 1
/** The last line is looked for over at most this long. */
const LAST_LINE_SECONDS = 12
/** A line found with less confidence than this is left to the old timing. */
export const MIN_LINE_CONFIDENCE = 0.15
/** The song's offset is only trusted from this many lines found. */
const MIN_OFFSET_LINES = 3
/** An offset smaller than this isn't worth a second look. */
const MIN_OFFSET_SECONDS = 0.05

export interface AlignedWord {
  readonly startSeconds: number
  /** When its last letter is heard: the word may be held longer. */
  readonly endSeconds: number
  /** How sure the model is of its letters, 0 to 1. */
  readonly confidence: number
}

export interface AlignedLine {
  /** One for each of the line's words; none for a word without letters to hear ("12:30", "♪"). */
  readonly words: ReadonlyArray<AlignedWord | undefined>
  readonly confidence: number
}

export interface AlignedLyrics {
  /** How far the singing runs after LRCLIB's times, in seconds (negative: before). */
  readonly offsetSeconds: number
  /** One for each of the lyrics' lines; none for a break or a line not found. */
  readonly lines: ReadonlyArray<AlignedLine | undefined>
}

const labelIndex = new Map<string, number>(LABELS.map((label, i) => [label, i]))

/** A word's letters as the model's labels, accents dropped; none for a word with none. */
export const tokensOf = (word: string): Array<number> =>
  Array.from(word.normalize("NFD").replace(/\p{M}/gu, "").replace(/[’‘`]/g, "'").toUpperCase(), (char) =>
    labelIndex.get(char)
  ).filter((index): index is number => index !== undefined && index !== BLANK && index !== WORD_GAP)

/** The words of a line of text. */
export const wordsOf = (text: string): Array<string> => text.split(/\s+/u).filter((word) => word !== "")

/**
 * Where `words` are sung between `fromSeconds` and `toSeconds`, or none when
 * none of them has letters or the window is too short to sing them in.
 */
export const alignWords = (
  letters: Letters,
  words: ReadonlyArray<string>,
  fromSeconds: number,
  toSeconds: number
): AlignedLine | undefined => {
  const width = LABELS.length
  const f0 = Math.max(0, Math.floor(fromSeconds * letters.frameRate))
  const f1 = Math.min(letters.frames, Math.ceil(toSeconds * letters.frameRate))
  const frames = f1 - f0
  const tokenWords: Array<number> = []
  const tokens: Array<number> = []
  words.forEach((word, w) => {
    const letters = tokensOf(word)
    if (letters.length === 0) return
    if (tokens.length > 0) {
      tokens.push(WORD_GAP)
      tokenWords.push(-1)
    }
    for (const token of letters) {
      tokens.push(token)
      tokenWords.push(w)
    }
  })
  if (tokens.length === 0 || frames < tokens.length) return undefined

  // States: 0 is the star before the line, 1..S CTC's (blank, token, blank,
  // …, token, blank), S + 1 the star after it.
  const ctcStates = 2 * tokens.length + 1
  const states = ctcStates + 2
  const after = states - 1
  const lp = letters.logProbs
  const emission = (t: number, n: number): number => {
    const row = (f0 + t) * width
    if (n === 0 || n === after) {
      let best = Number.NEGATIVE_INFINITY
      for (let c = 0; c < width; c++) best = Math.max(best, lp[row + c] ?? Number.NEGATIVE_INFINITY)
      return best
    }
    const s = n - 1
    return lp[row + (s % 2 === 0 ? BLANK : (tokens[(s - 1) / 2] ?? BLANK))] ?? Number.NEGATIVE_INFINITY
  }
  /** Whether state `n` may be reached by skipping the one before it. */
  const canSkip = (n: number): boolean => {
    if (n === after) return true
    const s = n - 1
    if (s === 1) return true
    return s % 2 === 1 && s >= 3 && tokens[(s - 1) / 2] !== tokens[(s - 3) / 2]
  }

  let score = new Float64Array(states).fill(Number.NEGATIVE_INFINITY)
  let next = new Float64Array(states)
  const back = new Uint8Array(frames * states)
  score[0] = emission(0, 0)
  score[1] = emission(0, 1)
  score[2] = emission(0, 2)
  for (let t = 1; t < frames; t++) {
    for (let n = 0; n < states; n++) {
      let best = score[n] ?? Number.NEGATIVE_INFINITY
      let step = 0
      if (n >= 1 && (score[n - 1] ?? Number.NEGATIVE_INFINITY) > best) {
        best = score[n - 1] ?? Number.NEGATIVE_INFINITY
        step = 1
      }
      if (n >= 2 && canSkip(n) && (score[n - 2] ?? Number.NEGATIVE_INFINITY) > best) {
        best = score[n - 2] ?? Number.NEGATIVE_INFINITY
        step = 2
      }
      next[n] = best === Number.NEGATIVE_INFINITY ? best : best + emission(t, n)
      back[t * states + n] = step
    }
    ;[score, next] = [next, score]
  }
  // The path ends after the line: on the star, the last blank, or the last token.
  let end = after
  for (const n of [after - 1, after - 2]) {
    if ((score[n] ?? Number.NEGATIVE_INFINITY) > (score[end] ?? Number.NEGATIVE_INFINITY)) end = n
  }
  if (!Number.isFinite(score[end] ?? Number.NEGATIVE_INFINITY)) return undefined

  // Each token's first and last frame, and how sure the model was of it there.
  const first = new Int32Array(tokens.length).fill(-1)
  const last = new Int32Array(tokens.length).fill(-1)
  const sure = new Float64Array(tokens.length)
  let n = end
  for (let t = frames - 1; t >= 0; t--) {
    const s = n - 1
    if (n !== 0 && n !== after && s % 2 === 1) {
      const k = (s - 1) / 2
      first[k] = t
      if (last[k] === -1) last[k] = t
      sure[k] = (sure[k] ?? 0) + Math.exp(emission(t, n))
    }
    n -= back[t * states + n] ?? 0
  }

  const timed: Array<AlignedWord | undefined> = words.map((_, w) => {
    let start = -1
    let stop = -1
    let total = 0
    let count = 0
    tokenWords.forEach((owner, k) => {
      if (owner !== w) return
      const from = first[k] ?? -1
      const to = last[k] ?? -1
      if (from === -1) return
      if (start === -1) start = from
      stop = to
      total += sure[k] ?? 0
      count += to - from + 1
    })
    if (start === -1) return undefined
    return {
      startSeconds: (f0 + start) / letters.frameRate,
      endSeconds: (f0 + stop + 1) / letters.frameRate,
      confidence: total / count
    }
  })
  const found = timed.filter((word): word is AlignedWord => word !== undefined)
  if (found.length === 0) return undefined
  return { words: timed, confidence: found.reduce((sum, word) => sum + word.confidence, 0) / found.length }
}

const firstWord = (line: AlignedLine) => line.words.find((word) => word !== undefined)
const lastWord = (line: AlignedLine) => line.words.findLast((word) => word !== undefined)

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** Each of `lines` found in the singing, around its time moved by `offset`. */
const alignAll = (
  letters: Letters,
  lines: ReadonlyArray<LyricLine>,
  durationSeconds: number,
  offset: number
): Array<AlignedLine | undefined> =>
  lines.map((line, i) => {
    const words = wordsOf(line.text)
    if (words.length === 0) return undefined
    const nextStart = lines[i + 1]?.startSeconds ?? Math.min(durationSeconds, line.startSeconds + LAST_LINE_SECONDS)
    const aligned = alignWords(
      letters,
      words,
      line.startSeconds + offset - SEARCH_BEFORE_SECONDS,
      Math.max(nextStart, line.startSeconds) + offset + SEARCH_AFTER_SECONDS
    )
    return aligned !== undefined && aligned.confidence >= MIN_LINE_CONFIDENCE ? aligned : undefined
  })

/** How far the found lines start from LRCLIB's times: their median, or 0 from too few. */
const offsetOf = (lines: ReadonlyArray<LyricLine>, found: ReadonlyArray<AlignedLine | undefined>): number => {
  const offsets = found.flatMap((aligned, i) => {
    const word = aligned === undefined ? undefined : firstWord(aligned)
    const line = lines[i]
    return word === undefined || line === undefined ? [] : [word.startSeconds - line.startSeconds]
  })
  return offsets.length >= MIN_OFFSET_LINES ? median(offsets) : 0
}

/**
 * The lyrics' lines found in the singing; see the module comment. Lines
 * that would start before the one found before them has started its last
 * word are left out, so the lines stay in order.
 */
export const alignLyrics = (
  letters: Letters,
  lines: ReadonlyArray<LyricLine>,
  durationSeconds: number
): AlignedLyrics => {
  const firstLook = alignAll(letters, lines, durationSeconds, 0)
  const offset = offsetOf(lines, firstLook)
  const found = Math.abs(offset) < MIN_OFFSET_SECONDS ? firstLook : alignAll(letters, lines, durationSeconds, offset)
  let lastStart = Number.NEGATIVE_INFINITY
  const ordered = found.map((aligned) => {
    if (aligned === undefined) return undefined
    const start = firstWord(aligned)?.startSeconds ?? Number.NEGATIVE_INFINITY
    if (start <= lastStart) return undefined
    lastStart = lastWord(aligned)?.startSeconds ?? start
    return aligned
  })
  return { offsetSeconds: offsetOf(lines, found), lines: ordered }
}
