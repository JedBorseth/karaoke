/*
 * How well the charts' word times follow the singing: charts each song again
 * with the code as it is now, from what its prep kept (`pitch.json`,
 * `letters.json`) and its LRCLIB lines, and holds the words up against an
 * independent hearing of the same vocals, Whisper's word timestamps. The
 * `sync-review` skill (`.agents/skills/sync-review`) says how to make the
 * corpus; this is the fast half of its loop, a second or two a song.
 *
 *   node apps/server/scripts/sync-score.ts <dataDir> <evalDir> [videoId…] [--words]
 *
 * `<evalDir>/<videoId>/` holds `lyrics.json` (what `GET /lyrics/:videoId`
 * answers) and `whisper.json` (`{ words: [{ text, start, end, p }] }`).
 *
 * Whisper starts words early (often where the word before it ends), so its
 * times are a yardstick for gross errors, not for the last 50 ms. Per song:
 *
 * Whisper's starts are first moved past a breath at the start of the word
 * (see `heardStart`). Then:
 *
 * - matched: the chart's words found in Whisper's, in order, by spelling;
 * - bias: the median of chart minus Whisper start, over matched words;
 * - ±0.3 / ±0.6: matched words within that of Whisper's start, after bias;
 * - >1.5s: matched words that far off: the wrong line, or a crushed one;
 * - crushed: words in runs of three or more each shorter than 0.12 s;
 * - silent: words whose first 150 ms the vocals are quiet through;
 * - lag: the median of how long after the nearest note onset (from 0.5 s
 *   before to 0.1 s after) words start, in ms: how late the wipe runs
 *   against the singing itself.
 */

import fs from "node:fs"
import path from "node:path"
import type { ChartLine, LyricLine } from "@karaoke/api"
import { Option } from "effect"
import { chartOf } from "../src/karaoke/chart.ts"
import { lettersFrom } from "../src/karaoke/letters.ts"
import { type PitchTrack, pitchTrackOf } from "../src/karaoke/track.ts"

interface HeardWord {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly p: number
}

interface ChartedWord {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly line: number
}

const args = process.argv.slice(2)
const showWords = args.includes("--words")
const [dataDir, evalDir, ...only] = args.filter((arg) => !arg.startsWith("--"))
if (dataDir === undefined || evalDir === undefined) {
  console.error("usage: node apps/server/scripts/sync-score.ts <dataDir> <evalDir> [videoId…] [--words]")
  process.exit(2)
}

const normal = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘`]/g, "'")
    .replace(/[^a-z0-9']/g, "")
    .replace(/in'$/, "ing")

/** How alike two spellings are, 0 to 1 (1 minus their edit distance over the longer). */
const likeness = (a: string, b: string): number => {
  if (a === b) return 1
  if (a.length === 0 || b.length === 0) return 0
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    row = next
  }
  return 1 - (row[b.length] ?? 0) / Math.max(a.length, b.length)
}

/** Words this far apart in time aren't the same sung word. */
const MATCH_WINDOW_SECONDS = 6
const MIN_LIKENESS = 0.6

/** The chart's words matched to Whisper's, in order: a pair of indices for each. */
const match = (charted: ReadonlyArray<ChartedWord>, heard: ReadonlyArray<HeardWord>): Array<[number, number]> => {
  const n = charted.length
  const m = heard.length
  const a = charted.map((word) => normal(word.text))
  const b = heard.map((word) => normal(word.text))
  const score = new Float64Array((n + 1) * (m + 1))
  const step = new Uint8Array((n + 1) * (m + 1))
  const at = (i: number, j: number) => i * (m + 1) + j
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i === 0 && j === 0) continue
      let best = Number.NEGATIVE_INFINITY
      let how = 0
      if (i > 0 && (score[at(i - 1, j)] ?? 0) > best) {
        best = score[at(i - 1, j)] ?? 0
        how = 1
      }
      if (j > 0 && (score[at(i, j - 1)] ?? 0) > best) {
        best = score[at(i, j - 1)] ?? 0
        how = 2
      }
      if (i > 0 && j > 0) {
        const c = charted[i - 1]
        const h = heard[j - 1]
        const alike = likeness(a[i - 1] ?? "", b[j - 1] ?? "")
        if (
          c !== undefined &&
          h !== undefined &&
          alike >= MIN_LIKENESS &&
          Math.abs(c.start - h.start) <= MATCH_WINDOW_SECONDS
        ) {
          const gain = (score[at(i - 1, j - 1)] ?? 0) + alike
          if (gain > best) {
            best = gain
            how = 3
          }
        }
      }
      score[at(i, j)] = best
      step[at(i, j)] = how
    }
  }
  const pairs: Array<[number, number]> = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    const how = step[at(i, j)]
    if (how === 3) {
      pairs.push([i - 1, j - 1])
      i--
      j--
    } else if (how === 1) i--
    else j--
  }
  return pairs.reverse()
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((x, y) => x - y)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length === 0
    ? 0
    : sorted.length % 2 === 1
      ? (sorted[middle] ?? 0)
      : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** Loud enough to be singing: this share of the vocals' loud frames. */
const gateOf = (track: PitchTrack): number => {
  const loud = Array.from(track.rms).sort((x, y) => x - y)
  return 0.08 * (loud[Math.floor(loud.length * 0.95)] ?? 0)
}

/**
 * Whisper's start for a word, moved past a breath: Whisper often starts a
 * word where the one before it ends, so when the vocals go quiet for 100 ms
 * or more early in the word, it starts where they come back.
 */
const heardStart = (track: PitchTrack, gate: number, word: HeardWord): number => {
  const rate = track.frameRate
  const from = Math.round(word.start * rate)
  const to = Math.min(track.rms.length, Math.round((word.end - 0.05) * rate))
  let quiet = 0
  let onset = -1
  for (let t = from; t < to; t++) {
    if ((track.rms[t] ?? 0) < gate) quiet++
    else {
      if (quiet >= 0.1 * rate) onset = t
      quiet = 0
    }
  }
  return onset === -1 ? word.start : onset / rate
}

/** Whether the vocals are quiet from `start` for 150 ms. */
const quietAt = (track: PitchTrack, gate: number, start: number): boolean => {
  const from = Math.max(0, Math.round(start * track.frameRate))
  const to = Math.min(track.rms.length, from + Math.round(0.15 * track.frameRate))
  for (let t = from; t < to; t++) if ((track.rms[t] ?? 0) >= gate) return false
  return true
}

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"))

const ids =
  only.length > 0 ? only : fs.readdirSync(evalDir).filter((id) => fs.existsSync(path.join(evalDir, id, "whisper.json")))
const rows: Array<Record<string, string | number>> = []
for (const id of ids) {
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
  const gate = gateOf(track)
  const heard = ((readJson(path.join(evalDir, id, "whisper.json")) as { words: Array<HeardWord> }).words ?? [])
    .filter((word) => normal(word.text) !== "")
    .map((word) => ({ ...word, start: heardStart(track, gate, word) }))
  const started = performance.now()
  const chart = chartOf(track, lyrics.lines, letters)
  const took = performance.now() - started
  const charted: Array<ChartedWord> = chart.lines.flatMap((line: ChartLine, l) =>
    line.words.map((word) => ({ text: word.text, start: word.startSeconds, end: word.endSeconds, line: l }))
  )
  const pairs = match(charted, heard)
  const deltas = pairs.map(([c, h]) => (charted[c]?.start ?? 0) - (heard[h]?.start ?? 0))
  const bias = median(deltas)
  const off = deltas.map((delta) => Math.abs(delta - bias))
  let crushed = 0
  let run = 0
  charted.forEach((word, i) => {
    run = word.end - word.start < 0.12 ? run + 1 : 0
    if (run === 3) crushed += 3
    else if (run > 3) crushed += 1
    if (i === charted.length - 1) run = 0
  })
  const silent = charted.filter((word) => quietAt(track, gate, word.start)).length
  const onsets = chart.notes.map((note) => note.startSeconds)
  const lags = charted.flatMap((word) => {
    const near = onsets.filter((onset) => onset >= word.start - 0.5 && onset <= word.start + 0.1)
    const nearest = near.reduce(
      (best, onset) => (Math.abs(onset - word.start) < Math.abs(best - word.start) ? onset : best),
      Number.POSITIVE_INFINITY
    )
    return Number.isFinite(nearest) ? [word.start - nearest] : []
  })
  const share = (count: number, of: number) => (of === 0 ? "-" : `${Math.round((100 * count) / of)}%`)
  rows.push({
    song: id,
    words: charted.length,
    matched: share(pairs.length, charted.length),
    bias: bias.toFixed(2),
    "±0.15": share(off.filter((x) => x <= 0.15).length, off.length),
    "±0.3": share(off.filter((x) => x <= 0.3).length, off.length),
    "±0.6": share(off.filter((x) => x <= 0.6).length, off.length),
    ">1.5s": off.filter((x) => x > 1.5).length,
    crushed,
    silent,
    lag: Math.round(1000 * median(lags)),
    ms: Math.round(took)
  })
  if (showWords) {
    const pairOf = new Map(pairs.map(([c, h]) => [c, h]))
    let lastLine = -1
    charted.forEach((word, c) => {
      if (word.line !== lastLine) {
        lastLine = word.line
        process.stdout.write(`\n[${word.start.toFixed(2)}] `)
      }
      const h = pairOf.get(c)
      const delta = h === undefined ? "" : `${(word.start - (heard[h]?.start ?? 0) - bias).toFixed(2)}`
      const flag = h !== undefined && Math.abs(Number(delta)) > 0.6 ? "!" : ""
      process.stdout.write(`${word.text}(${word.start.toFixed(2)}${delta === "" ? "" : ` ${delta}${flag}`}) `)
    })
    process.stdout.write("\n\n")
  }
}
console.table(rows)
