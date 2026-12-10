import type { LyricLine } from "@karaoke/api"
import { BLANK, LABELS, type Letters, WORD_GAP } from "./letters.ts"

/*
 * Lines the lyrics up with the singing (CTC forced alignment): the model
 * heard letters in the vocals (`letters.ts`), the lyrics say which letters
 * come in which order, and the likeliest path through the frames that spells
 * them out says when each word is sung.
 *
 * LRCLIB's line times are close but not exact: a song's copy runs early or
 * late by up to a second or so, and each line by a little more. A first look
 * finds each line on its own, in a window around its time, a little before
 * it starts to a little after the next line does; the song's offset (the
 * median of where its lines were found against where LRCLIB put them) moves
 * every window.
 *
 * Then the whole song is lined up in one path (`alignSong`), each line kept
 * to its window, so the lines are found in order: a chorus that sings "how
 * can I get through" in line after line can't have one line take the next
 * one's singing. Between lines the audio can be anything (a "star" state
 * that takes whichever letter fits best). Words in parentheses (backing
 * vocals, ad-libs) may be passed over, at a cost a letter, when they aren't
 * heard: they're often sung under the lead, or not at all. And a word gains
 * a little for starting where a note of the vocals starts: a held vowel
 * ("niiight") is mostly blank to the model, and without it a word's first
 * letter drifts onto whatever faint letter it hears later in the note.
 *
 * A line the model is unsure of (it hears few of its letters) is left out:
 * the chart times it the old way, from LRCLIB's time moved by the offset.
 */

/** A line is looked for from this long before its time. */
export const SEARCH_BEFORE_SECONDS = 4
/** ...to this long after the next line's time. */
export const SEARCH_AFTER_SECONDS = 3
/** The last line is looked for over at most this long. */
const LAST_LINE_SECONDS = 12
/** A line found with less confidence than this is left to the old timing. */
export const MIN_LINE_CONFIDENCE = 0.15
/** The song's offset is only trusted from this many lines found. */
const MIN_OFFSET_LINES = 3
/** An offset smaller than this isn't worth a second look. */
const MIN_OFFSET_SECONDS = 0.05

/** What starting a word where a note starts is worth (in log-probability). */
export const ONSET_BONUS = 4
/** A word's first letter may be heard this long after its note starts and still count as starting on it. */
const ONSET_REACH_SECONDS = 0.12

/** What starting a line a second from its time (moved by the offset) costs: it settles ties between repeated lines. */
export const DRIFT_COST_PER_SECOND = 1

/** What passing over a word in parentheses costs, a letter (in log-probability). */
export const SKIP_COST_PER_LETTER = 6

export interface AlignedWord {
  readonly startSeconds: number
  /** When its last letter is heard: the word may be held longer. */
  readonly endSeconds: number
  /** How sure the model is of its letters, 0 to 1. */
  readonly confidence: number
  /** When each of its letters (`tokensOf`, in order) is first heard. */
  readonly letterSeconds: ReadonlyArray<number>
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

/** Words written short that are sung long. */
const SPOKEN: Record<string, string> = {
  mr: "mister",
  mrs: "missus",
  ms: "miz",
  dr: "doctor",
  st: "saint",
  jr: "junior",
  vs: "versus",
  "&": "and",
  "+": "plus",
  "%": "percent"
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
const TEENS = ["thir", "four", "fif", "six", "seven", "eigh", "nine"]
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]

/** A whole number as it's said, up to 9999; years as years ("nineteen ninety nine"). */
export const numberWords = (n: number): string => {
  if (n <= 12) return ONES[n] ?? ""
  if (n < 20) return `${TEENS[n - 13] ?? ""}teen`
  if (n < 100) return `${TENS[Math.floor(n / 10)] ?? ""}${n % 10 === 0 ? "" : ` ${ONES[n % 10]}`}`
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} hundred${n % 100 === 0 ? "" : ` ${numberWords(n % 100)}`}`
  if ((n >= 1100 && n < 2000) || (n >= 2010 && n < 2100)) {
    const low = n % 100
    return `${numberWords(Math.floor(n / 100))} ${low === 0 ? "hundred" : low < 10 ? `oh ${numberWords(low)}` : numberWords(low)}`
  }
  if (n < 10000) return `${ONES[Math.floor(n / 1000)]} thousand${n % 1000 === 0 ? "" : ` ${numberWords(n % 1000)}`}`
  return String(n)
}

/** A written word as it's sung: abbreviations and numbers said out, apostrophes at its edges dropped. */
export const spokenOf = (word: string): string => {
  const plain = word.normalize("NFD").replace(/\p{M}/gu, "").replace(/[’‘`]/g, "'")
  const bare = plain.toLowerCase().replace(/^[^a-z0-9&+%]+|[^a-z0-9&+%]+$/g, "")
  const spoken = SPOKEN[bare]
  if (spoken !== undefined) return spoken
  // Numbers, and times like 12:30.
  if (/^\d+(:\d\d)?$/.test(bare))
    return bare
      .split(":")
      .map((part) => numberWords(Number(part)))
      .join(" ")
  return plain.replace(/^'+|'+$/g, "").replace(/^(\W*)'+|'+(\W*)$/g, "$1$2")
}

/** A word's letters as the model's labels, as it's sung (`spokenOf`), accents dropped; none for a word with none. */
export const tokensOf = (word: string): Array<number> =>
  Array.from(spokenOf(word).toUpperCase(), (char) => (char === " " ? WORD_GAP : labelIndex.get(char))).filter(
    (index): index is number => index !== undefined && index !== BLANK
  )

/** The letters `tokensOf` spells a word with, one character a token, lower case ("12:30": "twelve thirty"). */
export const lettersHeardOf = (word: string): string =>
  tokensOf(word)
    .map((token) => (LABELS[token] === "|" ? " " : (LABELS[token] ?? "")).toLowerCase())
    .join("")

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
    const letterSeconds: Array<number> = []
    tokenWords.forEach((owner, k) => {
      if (owner !== w) return
      const from = first[k] ?? -1
      const to = last[k] ?? -1
      if (from === -1) return
      if (start === -1) start = from
      stop = to
      total += sure[k] ?? 0
      count += to - from + 1
      letterSeconds.push((f0 + from) / letters.frameRate)
    })
    if (start === -1) return undefined
    return {
      startSeconds: (f0 + start) / letters.frameRate,
      endSeconds: (f0 + stop + 1) / letters.frameRate,
      confidence: total / count,
      letterSeconds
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

/** Where line `i` is looked for, its time moved by `offset`: from and to, in seconds. */
const windowOf = (
  lines: ReadonlyArray<LyricLine>,
  i: number,
  durationSeconds: number,
  offset: number
): readonly [number, number] => {
  const line = lines[i]
  const start = line?.startSeconds ?? 0
  const nextStart = lines[i + 1]?.startSeconds ?? Math.min(durationSeconds, start + LAST_LINE_SECONDS)
  return [start + offset - SEARCH_BEFORE_SECONDS, Math.max(nextStart, start) + offset + SEARCH_AFTER_SECONDS]
}

const sure = (aligned: AlignedLine | undefined): AlignedLine | undefined =>
  aligned !== undefined && aligned.confidence >= MIN_LINE_CONFIDENCE ? aligned : undefined

/** Each of `lines` found in the singing on its own, around its time moved by `offset`. */
const alignAll = (
  letters: Letters,
  lines: ReadonlyArray<LyricLine>,
  durationSeconds: number,
  offset: number
): Array<AlignedLine | undefined> =>
  lines.map((line, i) => {
    const words = wordsOf(line.text)
    if (words.length === 0) return undefined
    const [from, to] = windowOf(lines, i, durationSeconds, offset)
    return sure(alignWords(letters, words, from, to))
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

interface State {
  /** -1 the star (anything), else a label: blank, word gap or letter. */
  readonly label: number
  /** The frames it may be in, `from` to `to` (exclusive). A star's runs to the end of the line after it. */
  readonly from: number
  to: number
  /** The states it may follow, other than itself, each with what the step costs. */
  readonly preds: Array<{ readonly state: number; readonly cost: number }>
  /** The line and token it spells, for a letter or word gap. */
  readonly line: number
  readonly token: number
  /** Whether it's a word's first letter. */
  readonly opens?: boolean
  /** For a line's first states: the star before the line, and the frame the line is due. */
  readonly entry?: { readonly from: number; readonly due: number }
}

interface LineTokens {
  readonly tokens: ReadonlyArray<number>
  /** The word each token spells; -1 for a word gap. */
  readonly owners: ReadonlyArray<number>
  /** Runs of tokens that may be passed over: a group of words in parentheses, `[first, last]`. */
  readonly optional: ReadonlyArray<readonly [number, number]>
}

const lineTokens = (words: ReadonlyArray<string>): LineTokens => {
  const tokens: Array<number> = []
  const owners: Array<number> = []
  const optional: Array<[number, number]> = []
  let depth = 0
  let groupStart = -1
  words.forEach((word, w) => {
    const opens = word.startsWith("(")
    const letters = tokensOf(word)
    if (opens && depth === 0) groupStart = -1
    if (opens) depth++
    if (letters.length > 0) {
      if (tokens.length > 0) {
        tokens.push(WORD_GAP)
        owners.push(-1)
      }
      if (depth > 0 && groupStart === -1) groupStart = tokens.length
      for (const token of letters) {
        tokens.push(token)
        owners.push(w)
      }
    }
    if (word.endsWith(")") && depth > 0) {
      depth--
      if (depth === 0 && groupStart !== -1) {
        optional.push([groupStart, tokens.length - 1])
        groupStart = -1
      }
    }
  })
  return { tokens, owners, optional }
}

/**
 * The whole song's lines found in one path through the letters, each line
 * kept to frames `windows[i]` (its search window); none when no path fits.
 */
export const alignSong = (
  letters: Letters,
  lines: ReadonlyArray<ReadonlyArray<string>>,
  windows: ReadonlyArray<readonly [number, number]>,
  dueSeconds: ReadonlyArray<number>,
  onsetSeconds: ReadonlyArray<number> = []
): Array<AlignedLine | undefined> | undefined => {
  const width = LABELS.length
  const frames = letters.frames
  const lp = letters.logProbs
  const states: Array<State> = []
  const parsed = lines.map(lineTokens)
  const at = (seconds: number) => Math.max(0, Math.min(frames, Math.round(seconds * letters.frameRate)))
  /** Each line's letter states, by token, to read the path back. */
  const tokenStates: Array<Array<number>> = parsed.map(() => [])

  // The star before the first line.
  states.push({ label: -1, from: 0, to: frames, preds: [], line: -1, token: -1 })
  let star = 0
  let lastFrom = 0
  parsed.forEach((line, i) => {
    const window = windows[i]
    if (line.tokens.length === 0 || window === undefined) return
    const from = Math.max(lastFrom, at(window[0]))
    const to = Math.max(from + 1, at(window[1]))
    lastFrom = from
    // The star before this line may last until this line's window ends.
    const before = states[star]
    if (before !== undefined) before.to = to
    const k0 = states.length
    const entry = { from: star, due: at(dueSeconds[i] ?? window[0]) }
    // blank, token, blank, …, token, blank: blank j at k0 + 2j, token j at k0 + 2j + 1.
    const blankAt = (j: number) => k0 + 2 * j
    const tokenAt = (j: number) => k0 + 2 * j + 1
    line.tokens.forEach((token, j) => {
      states.push({
        label: BLANK,
        from,
        to,
        preds: [{ state: j === 0 ? star : tokenAt(j - 1), cost: 0 }],
        line: i,
        token: -1,
        ...(j === 0 ? { entry } : {})
      })
      const preds = [{ state: blankAt(j), cost: 0 }]
      if (j === 0) preds.push({ state: star, cost: 0 })
      else if (line.tokens[j - 1] !== token) preds.push({ state: tokenAt(j - 1), cost: 0 })
      const opens = j === 0 || line.tokens[j - 1] === WORD_GAP
      states.push({ label: token, from, to, preds, line: i, token: j, opens, entry })
      tokenStates[i]?.push(tokenAt(j))
    })
    const last = line.tokens.length - 1
    states.push({ label: BLANK, from, to, preds: [{ state: tokenAt(last), cost: 0 }], line: i, token: -1 })
    const next: State = {
      label: -1,
      from,
      to: frames,
      preds: [
        { state: tokenAt(last), cost: 0 },
        { state: blankAt(last + 1), cost: 0 }
      ],
      line: -1,
      token: -1
    }
    const nextStar = states.length
    states.push(next)
    // Passing over a group in parentheses: from what comes before it to what comes after.
    for (const [first, end] of line.optional) {
      let letterCount = 0
      for (let j = first; j <= end; j++) if (line.tokens[j] !== WORD_GAP) letterCount++
      const cost = SKIP_COST_PER_LETTER * letterCount
      const from = first === 0 ? star : tokenAt(first - 1)
      if (end === last) next.preds.push({ state: from, cost })
      else states[tokenAt(end + 1)]?.preds.push({ state: from, cost })
    }
    star = nextStar
  })
  const lastStar = star
  const count = states.length

  // Which states each frame may be in: a run from lo to hi.
  const lo = new Int32Array(frames).fill(count)
  const hi = new Int32Array(frames).fill(-1)
  states.forEach((state, n) => {
    for (let t = state.from; t < state.to; t++) {
      if (n < (lo[t] ?? count)) lo[t] = n
      if (n > (hi[t] ?? -1)) hi[t] = n
    }
  })
  const offsets = new Int32Array(frames + 1)
  for (let t = 0; t < frames; t++)
    offsets[t + 1] = (offsets[t] ?? 0) + Math.max(0, (hi[t] ?? -1) - (lo[t] ?? count) + 1)
  // For each frame and state in its run, how far back the step into it came from (0: it stayed).
  const back = new Uint32Array(offsets[frames] ?? 0)

  // Frames a word may start on a note: from its onset to `ONSET_REACH_SECONDS` after.
  const onNote = new Uint8Array(frames)
  for (const onset of onsetSeconds) {
    for (let t = at(onset); t <= Math.min(frames - 1, at(onset + ONSET_REACH_SECONDS)); t++) onNote[t] = 1
  }

  const emission = (t: number, label: number): number => {
    const row = t * width
    if (label !== -1) return lp[row + label] ?? Number.NEGATIVE_INFINITY
    let best = Number.NEGATIVE_INFINITY
    for (let c = 0; c < width; c++) best = Math.max(best, lp[row + c] ?? Number.NEGATIVE_INFINITY)
    return best
  }

  let score = new Float64Array(count).fill(Number.NEGATIVE_INFINITY)
  let next = new Float64Array(count).fill(Number.NEGATIVE_INFINITY)
  // The run each array last held, to clear it before it's written again.
  let scoreRun: readonly [number, number] = [0, -1]
  let nextRun: readonly [number, number] = [0, -1]
  score[0] = emission(0, -1)
  scoreRun = [0, 0]
  for (let t = 1; t < frames; t++) {
    next.fill(Number.NEGATIVE_INFINITY, nextRun[0], nextRun[1] + 1)
    const first = lo[t] ?? count
    const lastState = hi[t] ?? -1
    const base = offsets[t] ?? 0
    for (let n = first; n <= lastState; n++) {
      const state = states[n]
      if (state === undefined || t < state.from || t >= state.to) continue
      let best = score[n] ?? Number.NEGATIVE_INFINITY
      let step = 0
      const bonus = state.opens === true && onNote[t] === 1 ? ONSET_BONUS : 0
      const drift =
        state.entry === undefined ? 0 : (DRIFT_COST_PER_SECOND * Math.abs(t - state.entry.due)) / letters.frameRate
      for (const pred of state.preds) {
        const value =
          (score[pred.state] ?? Number.NEGATIVE_INFINITY) -
          pred.cost +
          bonus -
          (pred.state === state.entry?.from ? drift : 0)
        if (value > best) {
          best = value
          step = n - pred.state
        }
      }
      if (best === Number.NEGATIVE_INFINITY) continue
      next[n] = best + emission(t, state.label)
      back[base + n - first] = step
    }
    nextRun = [first, lastState]
    ;[score, next] = [next, score]
    ;[scoreRun, nextRun] = [nextRun, scoreRun]
  }
  if (!Number.isFinite(score[lastStar] ?? Number.NEGATIVE_INFINITY)) return undefined

  // Read the path back: each token's first and last frame, and how sure the model was of it there.
  const firstFrame = new Int32Array(count).fill(-1)
  const lastFrame = new Int32Array(count).fill(-1)
  const sure = new Float64Array(count)
  let n = lastStar
  for (let t = frames - 1; t >= 0; t--) {
    const state = states[n]
    if (state !== undefined && state.token !== -1) {
      firstFrame[n] = t
      if (lastFrame[n] === -1) lastFrame[n] = t
      sure[n] = (sure[n] ?? 0) + Math.exp(emission(t, state.label))
    }
    if (t > 0) n -= back[(offsets[t] ?? 0) + n - (lo[t] ?? 0)] ?? 0
  }

  return lines.map((words, i) => {
    const line = parsed[i]
    const indices = tokenStates[i]
    if (line === undefined || indices === undefined || indices.length === 0) return undefined
    const timed: Array<AlignedWord | undefined> = words.map((_, w) => {
      let start = -1
      let stop = -1
      let total = 0
      let frameCount = 0
      const letterSeconds: Array<number> = []
      line.owners.forEach((owner, k) => {
        const state = indices[k]
        if (owner !== w || state === undefined) return
        const from = firstFrame[state] ?? -1
        if (from === -1) return
        if (start === -1) start = from
        stop = lastFrame[state] ?? from
        total += sure[state] ?? 0
        frameCount += stop - from + 1
        letterSeconds.push(from / letters.frameRate)
      })
      if (start === -1) return undefined
      return {
        startSeconds: start / letters.frameRate,
        endSeconds: (stop + 1) / letters.frameRate,
        confidence: total / frameCount,
        letterSeconds
      }
    })
    const found = timed.filter((word): word is AlignedWord => word !== undefined)
    if (found.length === 0) return undefined
    return { words: timed, confidence: found.reduce((sum, word) => sum + word.confidence, 0) / found.length }
  })
}

/**
 * The lyrics' lines found in the singing; see the module comment. Lines
 * that would start before the one found before them has started its last
 * word are left out, so the lines stay in order (the whole-song path keeps
 * them in order already; a first look's fallback may not).
 */
export const alignLyrics = (
  letters: Letters,
  lines: ReadonlyArray<LyricLine>,
  durationSeconds: number,
  onsetSeconds: ReadonlyArray<number> = []
): AlignedLyrics => {
  const firstLook = alignAll(letters, lines, durationSeconds, 0)
  const offset = offsetOf(lines, firstLook)
  const song = alignSong(
    letters,
    lines.map((line) => wordsOf(line.text)),
    lines.map((_, i) => windowOf(lines, i, durationSeconds, offset)),
    lines.map((line) => line.startSeconds + offset),
    onsetSeconds
  )
  const found =
    song?.map(sure) ??
    (Math.abs(offset) < MIN_OFFSET_SECONDS ? firstLook : alignAll(letters, lines, durationSeconds, offset))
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
