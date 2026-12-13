import type { ChartNote } from "@karaoke/api"
import { Array as Arr, Option, Schema } from "effect"
import { isSameSong } from "../lyrics/lrclib.ts"
import { notesOf, type SongChart, SongChartSchema, songChartOf, tuningOf } from "./chart.ts"
import type { PitchTrack } from "./track.ts"
import { applyFit, type Fit, fitHuman, fitReport, type Human, readUltrastar, type SungWord } from "./ultrastar.ts"

/*
 * A song played from a person's chart. allkaraoke (github.com/Asvarox/allkaraoke)
 * keeps about 8,000 hand-made UltraStar charts, each timed to a YouTube
 * video, with an index of them all. A song whose video, or whose title and
 * artist, are in the index is charted from the hand-made chart instead of
 * the vocals, once the chart is lined up with our copy of the song
 * (`fitHuman` in `ultrastar.ts`) and found to sit on its vocals well.
 *
 * This module is the part without the network: which charts may be the song
 * (`handChartCandidates`), and the song's chart from one (`handChartOf`).
 * The lining up takes a second or two of the CPU, so the server runs it in
 * a process of its own (`handChartRunner.ts`); `handCharts.ts` fetches.
 */

/** One chart in allkaraoke's index (`public/songs/index.json`). */
export const HandChartEntry = Schema.Struct({
  /** The chart's file: `public/songs/<id>.txt`. */
  id: Schema.String,
  artist: Schema.String,
  title: Schema.String,
  /** The YouTube video the chart is timed to. */
  video: Schema.optional(Schema.String)
})
export type HandChartEntry = typeof HandChartEntry.Type

const decodeEntry = Schema.decodeUnknownOption(HandChartEntry)

/** The index's entries, those that can't be read left out. */
export const handChartIndexOf = (json: unknown): ReadonlyArray<HandChartEntry> =>
  Array.isArray(json) ? Arr.getSomes(json.map((entry) => decodeEntry(entry))) : []

/** A word sung with its g dropped: "Believin'" as "Believing", as titles are spelled either way. */
const DROPPED_G = /(\p{L})in['’](?=$|[\s)\]])/giu

const gsPutBack = (title: string) => title.replace(DROPPED_G, "$1ing")

/** At most this many charts are tried for one song. */
const MAX_CANDIDATES = 3

/**
 * The charts that may be the song, best first: those timed to its very
 * video, then those of the same title by the same artist (as LRCLIB's
 * records are matched: labels like "(Official Video)" and "feat. X" aside,
 * a dropped g as good as a g, and a live take or remix never the studio
 * recording).
 */
export const handChartCandidates = (
  index: ReadonlyArray<HandChartEntry>,
  videoId: string,
  song: { readonly title: string; readonly artist: string }
): ReadonlyArray<HandChartEntry> => {
  const sameVideo = index.filter((entry) => entry.video === videoId)
  const sameSong =
    song.artist.trim() === ""
      ? []
      : index.filter((entry) =>
          isSameSong(
            { trackName: gsPutBack(entry.title), artistName: entry.artist },
            { title: gsPutBack(song.title), artist: song.artist }
          )
        )
  return Arr.dedupeWith([...sameVideo, ...sameSong], (a, b) => a.id === b.id).slice(0, MAX_CANDIDATES)
}

// HOW WELL IT FITS

/**
 * A chart is played only when, lined up, this share of its notes' time the
 * vocals sing their pitch (octaves aside). Hand-made charts of the bench's
 * sixteen songs agree 0.47 to 0.90 on their own songs; on other songs at
 * most 0.33.
 */
const MIN_AGREE = 0.4
/**
 * And this share of its ten-second windows agree on at least half their
 * notes' time: 0.46 to 1 on its own song, at most 0.23 on another.
 */
const MIN_GOOD_WINDOWS = 0.35
const GOOD_WINDOW = 0.5
/** And this share of its notes land on our copy: a copy lacking much of the chart's song is another cut of it. */
const MIN_KEPT = 0.8
/** A chart with fewer notes is no chart of a song. */
const MIN_NOTES = 20

/** How a hand-made chart sits on the song: what `handChartOf` decides by. */
export interface HandFit {
  readonly agree: number
  readonly goodWindows: number
  readonly kept: number
  readonly notes: number
}

export const HandChartVerdict = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Fits"), chart: SongChartSchema }),
  Schema.Struct({ _tag: Schema.Literal("Misfit"), reason: Schema.String })
])
export type HandChartVerdict = typeof HandChartVerdict.Type

const percent = (share: number) => `${Math.round(100 * share)}%`

/** Why a chart doesn't fit the song well enough to be played, if it doesn't. */
export const misfitOf = (fit: HandFit): Option.Option<string> => {
  if (fit.notes < MIN_NOTES) return Option.some(`it has only ${fit.notes} notes`)
  if (fit.kept < MIN_KEPT) return Option.some(`only ${percent(fit.kept)} of its notes are in this copy of the song`)
  if (fit.agree < MIN_AGREE) return Option.some(`the vocals sing its notes only ${percent(fit.agree)} of the time`)
  if (fit.goodWindows < MIN_GOOD_WINDOWS) {
    return Option.some(`only ${percent(fit.goodWindows)} of the song agrees with it`)
  }
  return Option.none()
}

// THE CHART

/** A word is shown at least this long. */
const MIN_WORD_SECONDS = 0.05

/**
 * The song's chart from a lined-up hand-made chart: its notes, in our
 * copy's key and the recording's tuning, and its lines and words as the
 * chart has them.
 */
export const chartFromHand = (human: Human, fit: Fit, tuning: number, madeBy: string): SongChart => {
  const fitted = applyFit(human, fit)
  const placed: Array<ChartNote> = fitted.notes
    .filter((note) => note.startSeconds >= 0 && note.endSeconds > note.startSeconds)
    .map((note) => ({ startSeconds: note.startSeconds, endSeconds: note.endSeconds, midi: note.midi + tuning }))
    .sort((a, b) => a.startSeconds - b.startSeconds)
  // A note ends where the next starts, at the latest: the TV sings one at a time.
  const notes = placed.map((note, index) => {
    const next = placed[index + 1]
    return next !== undefined && next.startSeconds < note.endSeconds
      ? { ...note, endSeconds: Math.max(next.startSeconds, note.startSeconds + 0.01) }
      : note
  })
  const byLine = new Map<number, Array<SungWord>>()
  for (const word of fitted.words) {
    if (word.start < 0) continue
    const words = byLine.get(word.line) ?? []
    words.push(word)
    byLine.set(word.line, words)
  }
  const lines = [...byLine.values()]
    .map((words) => {
      const sorted = [...words].sort((a, b) => a.start - b.start)
      const chartWords = sorted.map((word) => ({
        startSeconds: word.start,
        endSeconds: Math.max(word.end, word.start + MIN_WORD_SECONDS),
        text: word.text
      }))
      return {
        startSeconds: chartWords[0]?.startSeconds ?? 0,
        endSeconds: Math.max(...chartWords.map((word) => word.endSeconds)),
        words: chartWords
      }
    })
    .filter((line) => line.words.length > 0)
    .sort((a, b) => a.startSeconds - b.startSeconds)
  return { ...songChartOf(notes, lines, tuning), madeBy }
}

/** Who a chart says made it, else where it came from. */
const madeByOf = (human: Human): string => {
  const creator = human.header.get("CREATOR")?.trim() ?? ""
  return creator === "" ? "allkaraoke" : creator
}

/**
 * The song's chart from a hand-made UltraStar chart's text: lined up with
 * the vocals' pitch track, and played only when it sits on them well
 * (`misfitOf`). Every part of a duet is read.
 */
export const handChartOf = (text: string, track: PitchTrack): HandChartVerdict => {
  const human = readUltrastar(text, { parts: "all" })
  if (human.notes.length < MIN_NOTES) return { _tag: "Misfit", reason: `it has only ${human.notes.length} notes` }
  const fit = fitHuman(human, track)
  const report = fitReport(human, fit, track)
  const windows = report.windows.length
  const misfit = misfitOf({
    agree: report.agree,
    goodWindows: windows === 0 ? 0 : report.windows.filter((window) => window.agree >= GOOD_WINDOW).length / windows,
    kept: (human.notes.length - report.dropped) / human.notes.length,
    notes: human.notes.length
  })
  if (Option.isSome(misfit)) return { _tag: "Misfit", reason: misfit.value }
  // The recording's own tuning, from the notes heard in it: the chart's pitches are whole semitones.
  return { _tag: "Fits", chart: chartFromHand(human, fit, tuningOf(notesOf(track)), madeByOf(human)) }
}
