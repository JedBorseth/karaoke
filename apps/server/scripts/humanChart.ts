/*
 * Hand-made UltraStar charts as a yardstick for ours: reading one, lining it
 * up with our copy of the song, and holding a chart's notes up against it.
 * `chart-vs-human.ts` is the command; this is what it is made of, kept apart
 * so it can be tested (`test/humanChart.test.ts`).
 *
 * Reading a chart and lining it up with our copy of the song live in the
 * server (`src/karaoke/ultrastar.ts`, re-exported here): the chart store
 * plays songs from hand-made charts too.
 *
 * Scoring (`scoreNotes`, `moreScores`, `whyOf`) takes two lists of notes on
 * our copy's clock, so two hand-made charts can be held against each other
 * with the same code.
 */

import type { ChartNote } from "@karaoke/api"
import { type Chart, Scorer } from "@karaoke/dsp"
import { foldedGap, GRID, type HumanWord, median } from "../src/karaoke/ultrastar.ts"

export * from "../src/karaoke/ultrastar.ts"

export const ONSET_SECONDS = 0.1
export const PITCH_SEMITONES = 1

// SCORING

/** `notes` laid out a frame a second `GRID` times: each frame its note's pitch, NaN where there is none. */
export const raster = (notes: ReadonlyArray<ChartNote>, frames: number): Float32Array => {
  const out = new Float32Array(frames).fill(Number.NaN)
  for (const note of notes) {
    const from = Math.max(0, Math.round(note.startSeconds * GRID))
    const to = Math.min(frames, Math.round(note.endSeconds * GRID))
    for (let t = from; t < to; t++) out[t] = note.midi
  }
  return out
}

export interface Matching {
  /** For each of our notes, the index of the note of theirs it is matched with, or -1. */
  readonly ofOurs: Int32Array
  /** For each of their notes, the index of the note of ours it is matched with, or -1. */
  readonly ofTheirs: Int32Array
  readonly hits: number
}

/**
 * Our notes matched with theirs one to one: each of ours, in order, takes the
 * nearest free note of theirs starting within `onsetSeconds` and within a
 * semitone (octaves aside when `anyOctave`).
 */
export const matchNotes = (
  ours: ReadonlyArray<ChartNote>,
  theirs: ReadonlyArray<ChartNote>,
  onsetSeconds = ONSET_SECONDS,
  anyOctave = false
): Matching => {
  const ofOurs = new Int32Array(ours.length).fill(-1)
  const ofTheirs = new Int32Array(theirs.length).fill(-1)
  let hits = 0
  ours.forEach((note, index) => {
    let best = -1
    for (let k = 0; k < theirs.length; k++) {
      const other = theirs[k]
      if (other === undefined || ofTheirs[k] !== -1) continue
      const gap = Math.abs(other.startSeconds - note.startSeconds)
      const apart = anyOctave ? foldedGap(other.midi, note.midi) : Math.abs(other.midi - note.midi)
      if (gap <= onsetSeconds && apart <= PITCH_SEMITONES) {
        if (best === -1 || gap < Math.abs((theirs[best]?.startSeconds ?? 0) - note.startSeconds)) best = k
      }
    }
    if (best !== -1) {
      ofTheirs[best] = index
      ofOurs[index] = best
      hits++
    }
  })
  return { ofOurs, ofTheirs, hits }
}

const f1Of = (hits: number, ours: number, theirs: number) => {
  const precision = ours === 0 ? 0 : hits / ours
  const recall = theirs === 0 ? 0 : hits / theirs
  return { precision, recall, f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall) }
}

export const percent = (value: number) => `${(100 * value).toFixed(1)}`

/** The columns `chart-vs-human.ts` has always had, for notes: see its header. */
export const scoreNotes = (ours: ReadonlyArray<ChartNote>, theirs: ReadonlyArray<ChartNote>, frames: number) => {
  const { hits } = matchNotes(ours, theirs)
  const { precision, recall, f1 } = f1Of(hits, ours.length, theirs.length)
  const onsets = ours.map((note) =>
    theirs.reduce((nearest, other) => Math.min(nearest, Math.abs(other.startSeconds - note.startSeconds)), 9)
  )
  const ourFrames = raster(ours, frames)
  const theirFrames = raster(theirs, frames)
  let theirTime = 0
  let both = 0
  let right = 0
  let ourTime = 0
  let extra = 0
  for (let t = 0; t < frames; t++) {
    const mine = ourFrames[t] ?? Number.NaN
    const other = theirFrames[t] ?? Number.NaN
    if (!Number.isNaN(other)) theirTime++
    if (!Number.isNaN(mine)) ourTime++
    if (!Number.isNaN(other) && !Number.isNaN(mine)) {
      both++
      if (Math.abs(mine - other) <= PITCH_SEMITONES) right++
    }
    if (!Number.isNaN(mine) && Number.isNaN(other)) extra++
  }
  return {
    notes: ours.length,
    F1: percent(f1),
    P: percent(precision),
    R: percent(recall),
    onset: Math.round(1000 * median(onsets)),
    covered: percent(both / Math.max(1, theirTime)),
    pitch: percent(right / Math.max(1, both)),
    extra: percent(extra / Math.max(1, ourTime))
  }
}

const normal = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘`]/g, "'")
    .replace(/[^a-z0-9]/g, "")
    .replace(/in$/, "ing")

/** Pairs of words with the same spelling, in order, within 3 s: the longest such run (LCS). */
export const matchWords = (
  ours: ReadonlyArray<HumanWord>,
  theirs: ReadonlyArray<HumanWord>
): Array<readonly [number, number]> => {
  const n = ours.length
  const m = theirs.length
  const a = ours.map((word) => normal(word.text))
  const b = theirs.map((word) => normal(word.text))
  const table = new Uint16Array((n + 1) * (m + 1))
  const at = (i: number, j: number) => i * (m + 1) + j
  const same = (i: number, j: number) =>
    a[i] !== "" && a[i] === b[j] && Math.abs((ours[i]?.start ?? 0) - (theirs[j]?.start ?? 0)) < 3
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[at(i, j)] = same(i, j)
        ? (table[at(i + 1, j + 1)] ?? 0) + 1
        : Math.max(table[at(i + 1, j)] ?? 0, table[at(i, j + 1)] ?? 0)
    }
  }
  const pairs: Array<readonly [number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (same(i, j)) pairs.push([i++, j++])
    else if ((table[at(i + 1, j)] ?? 0) >= (table[at(i, j + 1)] ?? 0)) i++
    else j++
  }
  return pairs
}

/** The words' columns: the share of theirs we start within 150 ms and 300 ms of, and the median gap. */
export const scoreWords = (ours: ReadonlyArray<HumanWord>, theirs: ReadonlyArray<HumanWord>) => {
  const pairs = matchWords(ours, theirs)
  const signed = pairs.map(([i, j]) => (ours[i]?.start ?? 0) - (theirs[j]?.start ?? 0))
  const gaps = signed.map(Math.abs)
  return {
    "words ±0.15": percent(gaps.filter((gap) => gap <= 0.15).length / Math.max(1, theirs.length)),
    "words ±0.3": percent(gaps.filter((gap) => gap <= 0.3).length / Math.max(1, theirs.length)),
    "word gap": Math.round(1000 * median(gaps)),
    /** Not a column: ours minus theirs, the median in ms, to check a fit by. */
    wordBiasMs: Math.round(1000 * median(signed))
  }
}

// MORE COLUMNS

/** The mic's readings a second, as the app's scorer expects them. */
const READINGS_PER_SECOND = 1000 / 30
/** The lag the app's scorer first assumes: the simulated singer is heard this late, so it starts out right. */
const SINGER_LAG = 0.2

/**
 * What the app's own scorer (`@karaoke/dsp`) gives someone who sings
 * `sung` perfectly while `charted` is on screen: the share of the points.
 * The singer sings each note at its pitch (in the chart's tuning, since a
 * hand-made chart is in whole semitones), and nothing between notes.
 */
export const singScore = (charted: ReadonlyArray<ChartNote>, sung: ReadonlyArray<ChartNote>, tuning = 0): number => {
  if (charted.length === 0) return 0
  const chart: Chart = { tuning, low: 48, high: 72, notes: charted, lines: [] }
  const scorer = new Scorer(chart)
  const end = Math.max(charted.at(-1)?.endSeconds ?? 0, sung.at(-1)?.endSeconds ?? 0) + 1
  let index = 0
  for (let k = 0; k / READINGS_PER_SECOND < end; k++) {
    const seconds = k / READINGS_PER_SECOND
    while ((sung[index]?.endSeconds ?? Number.POSITIVE_INFINITY) <= seconds) index++
    const note = sung[index]
    const midi = note !== undefined && note.startSeconds <= seconds ? note.midi : null
    scorer.hear(seconds + SINGER_LAG, [[0, midi]])
  }
  return scorer.score() / 10_000
}

/** A note's end matches when it is this near the other's, or within this share of the other's length. */
const END_SECONDS = 0.1
const END_SHARE = 0.2

/**
 * Columns beside the old ones, for steering by:
 *
 * - `F1 50` / `F1 200`: the F1 with starts within 50 ms and 200 ms. Far
 *   apart, and the misses are near misses; close, and they are not about timing;
 * - `F1 oct`: the F1 with octaves aside, as the app scores a singer;
 * - `F1 len`: the F1 where the end must match too (within 100 ms or a fifth
 *   of their note's length);
 * - `game P`: the share of our chart's points the app gives someone singing
 *   their chart perfectly (our notes they wouldn't sing cost points);
 * - `game R`: the share of their chart's points it gives someone singing
 *   ours perfectly (their notes we lack cost points); `game F`: the two together.
 */
export const moreScores = (ours: ReadonlyArray<ChartNote>, theirs: ReadonlyArray<ChartNote>, tuning = 0) => {
  const f1At = (onsetSeconds: number, anyOctave = false) =>
    f1Of(matchNotes(ours, theirs, onsetSeconds, anyOctave).hits, ours.length, theirs.length).f1
  const matching = matchNotes(ours, theirs)
  let withEnds = 0
  matching.ofOurs.forEach((other, index) => {
    const mine = ours[index]
    const their = theirs[other]
    if (mine === undefined || their === undefined) return
    const allowed = Math.max(END_SECONDS, END_SHARE * (their.endSeconds - their.startSeconds))
    if (Math.abs(mine.endSeconds - their.endSeconds) <= allowed) withEnds++
  })
  // A hand-made chart is in whole semitones: its singer sings them in the recording's tuning.
  const inTune = (notes: ReadonlyArray<ChartNote>) => notes.map((note) => ({ ...note, midi: note.midi + tuning }))
  const gameP = singScore(ours, inTune(theirs), tuning)
  const gameR = singScore(inTune(theirs), ours, tuning)
  return {
    "F1 50": percent(f1At(0.05)),
    "F1 200": percent(f1At(0.2)),
    "F1 oct": percent(f1At(ONSET_SECONDS, true)),
    "F1 len": percent(f1Of(withEnds, ours.length, theirs.length).f1),
    "game P": percent(gameP),
    "game R": percent(gameR),
    "game F": percent(gameP + gameR === 0 ? 0 : (2 * gameP * gameR) / (gameP + gameR))
  }
}

// WHY

/** Why a note of theirs was missed, or a note of ours matched nothing. */
export type Cause =
  | "hit"
  /** A note of the other chart starts within 100 ms, at another pitch: an octave off, 1-2 semitones, or more. */
  | "pitch: octave"
  | "pitch: 1-2"
  | "pitch: more"
  /** The right pitch, starting 100-250 ms away: ours before theirs, or after. */
  | "ours early"
  | "ours late"
  /** It starts inside a note of the other chart (which started over 100 ms before), on its pitch or another. */
  | "inside, same pitch"
  | "inside, other pitch"
  /** The other chart has no note anywhere in it. */
  | "nothing there"
  | "other"

export const CAUSES: ReadonlyArray<Cause> = [
  "hit",
  "ours early",
  "ours late",
  "pitch: octave",
  "pitch: 1-2",
  "pitch: more",
  "inside, same pitch",
  "inside, other pitch",
  "nothing there",
  "other"
]

/** A start this far off, at the right pitch, is a note timed wrong rather than another note. */
const LATE_SECONDS = 0.25
/** A note starts inside another when the other still has this long to run. */
const INSIDE_SECONDS = 0.03
/** Pitches up to this far apart are a step out; further, another note altogether. */
const STEP_SEMITONES = 2.5

const pitchCause = (gap: number): Cause =>
  foldedGap(gap, 0) <= PITCH_SEMITONES
    ? "pitch: octave"
    : Math.abs(gap) <= STEP_SEMITONES
      ? "pitch: 1-2"
      : "pitch: more"

/**
 * Why `note` (unmatched) found no partner among `others`; `oursMinusTheirs`
 * turns a start gap (others minus note) into ours minus theirs.
 */
const causeOf = (note: ChartNote, others: ReadonlyArray<ChartNote>, oursMinusTheirs: 1 | -1): Cause => {
  let nearest: ChartNote | undefined
  let timedWrong: ChartNote | undefined
  let inside: ChartNote | undefined
  let overlaps = false
  for (const other of others) {
    const gap = Math.abs(other.startSeconds - note.startSeconds)
    const samePitch = Math.abs(other.midi - note.midi) <= PITCH_SEMITONES
    if (gap <= ONSET_SECONDS && !samePitch) {
      if (nearest === undefined || gap < Math.abs(nearest.startSeconds - note.startSeconds)) nearest = other
    }
    if (gap > ONSET_SECONDS && gap <= LATE_SECONDS && samePitch) {
      if (timedWrong === undefined || gap < Math.abs(timedWrong.startSeconds - note.startSeconds)) timedWrong = other
    }
    if (
      other.startSeconds < note.startSeconds - ONSET_SECONDS &&
      other.endSeconds > note.startSeconds + INSIDE_SECONDS
    ) {
      inside = other
    }
    if (other.startSeconds < note.endSeconds && other.endSeconds > note.startSeconds) overlaps = true
  }
  if (timedWrong !== undefined) {
    return oursMinusTheirs * (timedWrong.startSeconds - note.startSeconds) < 0 ? "ours early" : "ours late"
  }
  if (nearest !== undefined) return pitchCause(nearest.midi - note.midi)
  if (inside !== undefined) {
    return Math.abs(inside.midi - note.midi) <= PITCH_SEMITONES ? "inside, same pitch" : "inside, other pitch"
  }
  return overlaps ? "other" : "nothing there"
}

export interface Why {
  /** The cause of each of their notes, and of each of ours, in order. */
  readonly theirs: Array<Cause>
  readonly ours: Array<Cause>
  /** Among notes at the right pitch starting 100-250 ms off: ours minus theirs, the median in ms. */
  readonly offMs: number
  /** Among matched notes: ours minus theirs, the median in ms. */
  readonly hitMs: number
}

/**
 * Why each note of theirs was missed and why each of ours matched nothing.
 * `theirs`: "ours early/late" (we have it, timed wrong), "pitch: …" (we
 * have a note there at another pitch), "inside, …" (it starts inside a note
 * of ours: we held one note through two of theirs, or through a change of
 * pitch), "nothing there" (we have no note at all). `ours`: the same from
 * our side, where "inside, same pitch" is a note of theirs we cut in two,
 * "inside, other pitch" a wobble or slide we made a note of, and "nothing
 * there" a note where their chart is silent.
 */
export const whyOf = (ours: ReadonlyArray<ChartNote>, theirs: ReadonlyArray<ChartNote>): Why => {
  const matching = matchNotes(ours, theirs)
  const off: Array<number> = []
  const hit: Array<number> = []
  const theirCauses = theirs.map((note, index): Cause => {
    const mine = ours[matching.ofTheirs[index] ?? -1]
    if (mine !== undefined) {
      hit.push(mine.startSeconds - note.startSeconds)
      return "hit"
    }
    const cause = causeOf(note, ours, 1)
    if (cause === "ours early" || cause === "ours late") {
      const nearest = ours
        .filter((other) => Math.abs(other.midi - note.midi) <= PITCH_SEMITONES)
        .reduce(
          (best, other) =>
            Math.abs(other.startSeconds - note.startSeconds) < Math.abs(best)
              ? other.startSeconds - note.startSeconds
              : best,
          9
        )
      off.push(nearest)
    }
    return cause
  })
  const ourCauses = ours.map(
    (note, index): Cause => ((matching.ofOurs[index] ?? -1) !== -1 ? "hit" : causeOf(note, theirs, -1))
  )
  return {
    theirs: theirCauses,
    ours: ourCauses,
    offMs: Math.round(1000 * median(off)),
    hitMs: Math.round(1000 * median(hit))
  }
}

export const tally = (causes: ReadonlyArray<Cause>): Record<Cause, number> => {
  const counts = Object.fromEntries(CAUSES.map((cause) => [cause, 0])) as Record<Cause, number>
  for (const cause of causes) counts[cause]++
  return counts
}
