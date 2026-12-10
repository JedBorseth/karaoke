/*
 * How close the charts come to hand-made ones: charts each corpus song
 * again with the code as it is now (as `sync-score.ts` does) and holds its
 * notes and words up against a human UltraStar chart of the song. The
 * `sync-review` skill (`.agents/skills/sync-review`) says where to find
 * those; this is the yardstick for anything that changes the notes or the
 * words' times.
 *
 *   node apps/server/scripts/chart-vs-human.ts [--no-lyrics] <dataDir> <evalDir> [videoId…]
 *
 * `--no-lyrics` charts each song as one whose lyrics weren't found: the
 * notes from the vocals alone (`notesOf`), which is how to judge them
 * apart from what the words do to them. Its words columns are empty.
 *
 * `<evalDir>/<videoId>/` holds `lyrics.json` (what `GET /lyrics/:videoId`
 * answers) and one or more `ultrastar*.txt`. Never commit those: they hold
 * the song's lyrics.
 *
 * A hand-made chart was timed to its own copy of the song, so it is lined
 * up with ours first: the offset (and octave) at which its notes agree
 * best with the vocals' pitch, then a slow drift, from the offset that
 * fits each 30 s best (a chart made to a copy at another speed). The fit is
 * kept beside it (`ultrastar*.fit.json`) so every run is held up against
 * the same thing; delete it to fit again. Two hand-made charts of one song
 * agree on about 86% of their notes (onset+pitch F1): that is the ceiling.
 *
 * Per chart:
 *
 * - F1: notes starting within 100 ms of a human note and within a semitone
 *   of its pitch, matched one to one (P: share of ours, R: share of theirs);
 * - onset: the median gap from each of our notes' starts to the nearest
 *   human note start, in ms;
 * - covered: the share of the human notes' time we have a note in;
 * - pitch: the share of the time both have a note where ours is within a
 *   semitone of theirs;
 * - extra: the share of our notes' time where the human chart has none;
 * - words: the share of the human chart's words we start within 150 ms /
 *   300 ms of it, matched in order by spelling, and the median gap.
 */

import fs from "node:fs"
import path from "node:path"
import type { ChartNote, LyricLine } from "@karaoke/api"
import { Option } from "effect"
import { chartOf } from "../src/karaoke/chart.ts"
import { lettersFrom } from "../src/karaoke/letters.ts"
import { type PitchTrack, pitchTrackOf } from "../src/karaoke/track.ts"

const NO_LYRICS = "--no-lyrics"
const noLyrics = process.argv.includes(NO_LYRICS)
const [dataDir, evalDir, ...only] = process.argv.slice(2).filter((argument) => argument !== NO_LYRICS)
if (dataDir === undefined || evalDir === undefined) {
  console.error("usage: node apps/server/scripts/chart-vs-human.ts [--no-lyrics] <dataDir> <evalDir> [videoId…]")
  process.exit(2)
}

/** Frames a second, for laying notes out over time. */
const GRID = 100
const ONSET_SECONDS = 0.1
const PITCH_SEMITONES = 1

interface HumanWord {
  readonly text: string
  readonly start: number
}

interface Human {
  readonly notes: Array<ChartNote>
  readonly words: Array<HumanWord>
}

/** An UltraStar chart's pitched notes and its words, in seconds of its own copy. */
const readUltrastar = (text: string): Human => {
  const lines = text.split(/\r?\n/)
  const header = new Map<string, string>()
  for (const line of lines) {
    const found = /^#([A-Z0-9]+):(.*)$/i.exec(line.trim())
    if (found !== null) header.set((found[1] ?? "").toUpperCase(), (found[2] ?? "").trim())
  }
  const number = (key: string, otherwise: number) => {
    const value = Number((header.get(key) ?? "").replace(",", "."))
    return Number.isFinite(value) && header.has(key) ? value : otherwise
  }
  const beat = 60 / (number("BPM", 120) * 4)
  const gap = number("GAP", 0) / 1000
  const relative = (header.get("RELATIVE") ?? "").toLowerCase() === "yes"
  let base = 0
  let lineStarts = true
  let wordEnded = false
  const notes: Array<ChartNote> = []
  const words: Array<HumanWord> = []
  for (const line of lines) {
    const found = /^([:*FRG])\s*(-?\d+)\s+(\d+)\s+(-?\d+)\s?(.*)$/.exec(line)
    if (found === null) {
      if (line.startsWith("-")) {
        lineStarts = true
        const parts = line.slice(1).trim().split(/\s+/)
        if (relative) base += Number(parts.at(-1) ?? 0)
      }
      continue
    }
    const [, kind, at, length, pitch, syllable = ""] = found
    const start = gap + (base + Number(at)) * beat
    if (kind !== "F" && kind !== "R" && kind !== "G") {
      notes.push({ startSeconds: start, endSeconds: start + Number(length) * beat, midi: Number(pitch) + 60 })
    }
    // A word starts a line, or after a syllable that ends in a space, or with a space of its own.
    const sung = syllable.replace(/~/g, "")
    if (sung.trim() === "") continue
    const last = words.at(-1)
    if (lineStarts || wordEnded || syllable.startsWith(" ") || last === undefined) {
      words.push({ text: sung.trim(), start })
    } else words[words.length - 1] = { ...last, text: last.text + sung.trim() }
    lineStarts = false
    wordEnded = syllable.endsWith(" ")
  }
  return { notes, words }
}

/** `notes` laid out a frame a second `GRID` times: each frame its note's pitch, NaN where there is none. */
const raster = (notes: ReadonlyArray<ChartNote>, frames: number, shift = 0): Float32Array => {
  const out = new Float32Array(frames).fill(Number.NaN)
  for (const note of notes) {
    const from = Math.max(0, Math.round((note.startSeconds + shift) * GRID))
    const to = Math.min(frames, Math.round((note.endSeconds + shift) * GRID))
    for (let t = from; t < to; t++) out[t] = note.midi
  }
  return out
}

/** The vocals' pitch a frame each `1 / GRID` s. */
const vocalsOn = (track: PitchTrack, frames: number): Float32Array =>
  Float32Array.from({ length: frames }, (_, t) => track.midi[Math.floor((t / GRID) * track.frameRate)] ?? Number.NaN)

/** Frames where `notes` shifted by `shift` agree with the vocals within a semitone, octaves aside. */
const agreement = (notes: ReadonlyArray<ChartNote>, vocals: Float32Array, shift: number): number => {
  let count = 0
  for (const note of notes) {
    const from = Math.max(0, Math.round((note.startSeconds + shift) * GRID))
    const to = Math.min(vocals.length, Math.round((note.endSeconds + shift) * GRID))
    for (let t = from; t < to; t++) {
      const sung = vocals[t] ?? Number.NaN
      if (!Number.isNaN(sung) && Math.abs(((((sung - note.midi + 6) % 12) + 12) % 12) - 6) < 1) count++
    }
  }
  return count
}

const bestShift = (notes: ReadonlyArray<ChartNote>, vocals: Float32Array, from: number, to: number) => {
  let best = { shift: 0, count: -1 }
  for (let shift = from; shift <= to + 1e-9; shift += 0.02) {
    const count = agreement(notes, vocals, shift)
    if (count > best.count) best = { shift, count }
  }
  return best
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((x, y) => x - y)
  return sorted.length === 0 ? Number.NaN : (sorted[Math.floor(sorted.length / 2)] ?? Number.NaN)
}

interface Fit {
  /** Seconds added to the chart's times at its start and at its end, straight between. */
  readonly startShift: number
  readonly endShift: number
  readonly octave: number
}

/** Lines a hand-made chart up with our copy of the song. */
const fitHuman = (human: Human, track: PitchTrack): Fit => {
  const frames = Math.ceil((track.midi.length / track.frameRate) * GRID)
  const vocals = vocalsOn(track, frames)
  const offset = bestShift(human.notes, vocals, -15, 15).shift
  // The drift: the shift that fits each 30 s best, around the offset, fitted straight.
  const first = human.notes[0]?.startSeconds ?? 0
  const last = human.notes.at(-1)?.endSeconds ?? 0
  const points: Array<readonly [number, number]> = []
  for (let from = first; from < last; from += 30) {
    const part = human.notes.filter((note) => note.startSeconds >= from && note.startSeconds < from + 30)
    if (part.length >= 10) points.push([from + 15, bestShift(part, vocals, offset - 0.4, offset + 0.4).shift])
  }
  let startShift = offset
  let endShift = offset
  if (points.length >= 2) {
    const meanX = points.reduce((sum, [x]) => sum + x, 0) / points.length
    const meanY = points.reduce((sum, [, y]) => sum + y, 0) / points.length
    const slope =
      points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0) /
      points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0)
    startShift = meanY + slope * (first - meanX)
    endShift = meanY + slope * (last - meanX)
  }
  const fitted = shifted(human.notes, { startShift, endShift, octave: 0 }, first, last)
  const ours = raster(fitted, frames)
  const gaps: Array<number> = []
  for (let t = 0; t < frames; t++) {
    const sung = vocals[t] ?? Number.NaN
    const charted = ours[t] ?? Number.NaN
    if (!Number.isNaN(sung) && !Number.isNaN(charted)) gaps.push(sung - charted)
  }
  return { startShift, endShift, octave: 12 * Math.round(median(gaps) / 12) }
}

const shiftAt = (fit: Fit, first: number, last: number, seconds: number) =>
  last <= first
    ? fit.startShift
    : fit.startShift + ((seconds - first) / (last - first)) * (fit.endShift - fit.startShift)

const shifted = (notes: ReadonlyArray<ChartNote>, fit: Fit, first: number, last: number): Array<ChartNote> =>
  notes.map((note) => ({
    startSeconds: note.startSeconds + shiftAt(fit, first, last, note.startSeconds),
    endSeconds: note.endSeconds + shiftAt(fit, first, last, note.startSeconds),
    midi: note.midi + fit.octave
  }))

const normal = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘`]/g, "'")
    .replace(/[^a-z0-9]/g, "")
    .replace(/in$/, "ing")

/** Pairs of words with the same spelling, in order, within 3 s: the longest such run (LCS). */
const matchWords = (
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

const percent = (value: number) => `${(100 * value).toFixed(1)}`

const score = (chart: ReturnType<typeof chartOf>, human: Human, fit: Fit, frames: number) => {
  const first = human.notes[0]?.startSeconds ?? 0
  const last = human.notes.at(-1)?.endSeconds ?? 0
  const theirs = shifted(human.notes, fit, first, last)
  const from = (theirs[0]?.startSeconds ?? 0) - 1
  const to = (theirs.at(-1)?.endSeconds ?? 0) + 1
  const ours = chart.notes.filter((note) => note.endSeconds > from && note.startSeconds < to)
  const used = new Set<number>()
  let hits = 0
  for (const note of ours) {
    let best = -1
    for (let k = 0; k < theirs.length; k++) {
      const other = theirs[k]
      if (other === undefined || used.has(k)) continue
      const gap = Math.abs(other.startSeconds - note.startSeconds)
      if (gap <= ONSET_SECONDS && Math.abs(other.midi - note.midi) <= PITCH_SEMITONES) {
        if (best === -1 || gap < Math.abs((theirs[best]?.startSeconds ?? 0) - note.startSeconds)) best = k
      }
    }
    if (best !== -1) {
      used.add(best)
      hits++
    }
  }
  const precision = ours.length === 0 ? 0 : hits / ours.length
  const recall = theirs.length === 0 ? 0 : hits / theirs.length
  const onsets = ours.map((note) =>
    theirs.reduce((nearest, other) => Math.min(nearest, Math.abs(other.startSeconds - note.startSeconds)), 9)
  )
  const ourFrames = raster(ours, frames)
  const theirFrames = raster(theirs, frames)
  let theirTime = 0
  let covered = 0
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
      covered++
      both++
      if (Math.abs(mine - other) <= PITCH_SEMITONES) right++
    }
    if (!Number.isNaN(mine) && Number.isNaN(other)) extra++
  }
  const ourWords = chart.lines.flatMap((line) =>
    line.words.map((word) => ({ text: word.text, start: word.startSeconds }))
  )
  const theirWords = human.words.map((word) => ({ ...word, start: word.start + shiftAt(fit, first, last, word.start) }))
  const pairs = matchWords(ourWords, theirWords)
  const wordGaps = pairs.map(([i, j]) => Math.abs((ourWords[i]?.start ?? 0) - (theirWords[j]?.start ?? 0)))
  return {
    notes: ours.length,
    F1: percent(precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)),
    P: percent(precision),
    R: percent(recall),
    onset: Math.round(1000 * median(onsets)),
    covered: percent(covered / Math.max(1, theirTime)),
    pitch: percent(right / Math.max(1, both)),
    extra: percent(extra / Math.max(1, ourTime)),
    "words ±0.15": percent(wordGaps.filter((gap) => gap <= 0.15).length / Math.max(1, theirWords.length)),
    "words ±0.3": percent(wordGaps.filter((gap) => gap <= 0.3).length / Math.max(1, theirWords.length)),
    "word gap": Math.round(1000 * median(wordGaps))
  }
}

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"))

const ids = only.length > 0 ? only : fs.readdirSync(evalDir)
const rows: Array<Record<string, string | number>> = []
for (const id of ids) {
  const charts = fs.existsSync(path.join(evalDir, id))
    ? fs.readdirSync(path.join(evalDir, id)).filter((file) => /^ultrastar.*\.txt$/.test(file))
    : []
  if (charts.length === 0) continue
  const songDir = path.join(dataDir, "karaoke", id)
  const track = Option.getOrNull(pitchTrackOf(fs.readFileSync(path.join(songDir, "pitch.json"), "utf8")))
  if (track === null) {
    console.error(`${id}: no pitch.json`)
    continue
  }
  const lettersFile = path.join(songDir, "letters.json")
  const letters = fs.existsSync(lettersFile)
    ? Option.getOrNull(lettersFrom(fs.readFileSync(lettersFile, "utf8")))
    : null
  const lyrics = readJson(path.join(evalDir, id, "lyrics.json")) as { readonly lines: ReadonlyArray<LyricLine> }
  const chart = noLyrics ? chartOf(track, null) : chartOf(track, lyrics.lines, letters)
  const frames = Math.ceil((track.midi.length / track.frameRate) * GRID)
  for (const file of charts) {
    const human = readUltrastar(fs.readFileSync(path.join(evalDir, id, file), "utf8"))
    const fitFile = path.join(evalDir, id, file.replace(/\.txt$/, ".fit.json"))
    const fit = fs.existsSync(fitFile) ? (readJson(fitFile) as Fit) : fitHuman(human, track)
    if (!fs.existsSync(fitFile)) fs.writeFileSync(fitFile, `${JSON.stringify(fit)}\n`)
    rows.push({ song: id, chart: file, ...score(chart, human, fit, frames) })
  }
}
console.table(rows)
