import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { SongId } from "./Song.ts"

/*
 * Karaoke tracks: each queued song's vocals taken out on the server (HT-Demucs),
 * leaving an instrumental backing track, with the vocals kept as a guide.
 */

/**
 * How far a queued song is from having its karaoke track:
 *
 * - `Downloading`: its audio is not on the server yet.
 * - `Queued`: downloaded, waiting its turn for vocal separation (one song at a time).
 * - `Separating`: the vocals are coming out; `progress` goes from 0 to 1.
 * - `Ready`: `/karaoke/:videoId/instrumental.m4a` and `/vocals.m4a` are there.
 * - `Failed`: separating or downloading it failed; `message` says why.
 * - `Unavailable`: this server can't separate vocals (no separation model);
 *   the song plays with its original vocals.
 */
export const PrepStatus = Schema.Union([
  Schema.TaggedStruct("Downloading", {}),
  Schema.TaggedStruct("Queued", {}),
  Schema.TaggedStruct("Separating", {
    progress: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
  }),
  Schema.TaggedStruct("Ready", {}),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
  Schema.TaggedStruct("Unavailable", { message: Schema.String })
])
export type PrepStatus = typeof PrepStatus.Type

/** The song has no karaoke track yet: its prep status is not `Ready`. */
export class KaraokeTrackNotReady extends Schema.TaggedError<KaraokeTrackNotReady>()(
  "KaraokeTrackNotReady",
  { videoId: SongId },
  { httpApiStatus: 404 }
) {}

/**
 * A key change, in whole semitones: positive moves the song up, negative
 * down. A song can move half an octave either way.
 */
export const KeyShift = Schema.Int.check(Schema.isBetween({ minimum: -6, maximum: 6 }))
export type KeyShift = typeof KeyShift.Type

const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const NoteIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A sung note of the melody. `midi` is a fractional MIDI note number (A4 is 69, middle C 60). */
export const ChartNote = Schema.Struct({
  startSeconds: Seconds,
  endSeconds: Seconds,
  midi: Schema.Finite
})
export type ChartNote = typeof ChartNote.Type

/** A word of the lyrics, wiped from `startSeconds` to `endSeconds`. */
export const ChartWord = Schema.Struct({
  startSeconds: Seconds,
  endSeconds: Seconds,
  text: Schema.String
})
export type ChartWord = typeof ChartWord.Type

/**
 * A sung line, from its first word's start to its last word's end. Its notes
 * are `notes.slice(firstNote, firstNote + noteCount)` of the chart: the notes
 * whose middles fall inside the line (or a moment before it, as singers come
 * in early). A line with no notes found has `noteCount` 0.
 */
export const ChartLine = Schema.Struct({
  startSeconds: Seconds,
  endSeconds: Seconds,
  words: Schema.Array(ChartWord),
  firstNote: NoteIndex,
  noteCount: NoteIndex
})
export type ChartLine = typeof ChartLine.Type

/**
 * A song's karaoke chart: the melody its singer sang, found in the separated
 * vocals, and its lyrics timed word by word against that singing. Ready with
 * the song's karaoke track (prep status `Ready`).
 */
export const Chart = Schema.Struct({
  videoId: SongId,
  /** The key change the notes were moved by. */
  keyShift: KeyShift,
  /** How far the recording sits from concert pitch, in semitones (-0.5 to 0.5). Not moved by `keyShift`. */
  tuning: Schema.Finite,
  /** The song's range, its lowest and highest notes (ignoring a few outliers), in MIDI notes. */
  low: Schema.Finite,
  high: Schema.Finite,
  /** Every sung note, in order of `startSeconds`. */
  notes: Schema.Array(ChartNote),
  /** The sung lines, in order. Empty when the song has no timed lyrics. */
  lines: Schema.Array(ChartLine)
})
export type Chart = typeof Chart.Type

const trackEndpoint = <const Name extends string>(name: Name, path: `/${string}`, description: string) =>
  HttpApiEndpoint.get(name, path, {
    params: { videoId: SongId },
    // Browsers ask for byte ranges to seek; the answer is then 206 (or 416).
    headers: { range: Schema.optional(Schema.String) },
    success: HttpApiSchema.StreamUint8Array({ contentType: "audio/mp4" }),
    error: KaraokeTrackNotReady
  }).annotate(OpenApi.Description, description)

export class KaraokeApi extends HttpApiGroup.make("karaoke")
  .add(
    trackEndpoint(
      "instrumental",
      "/:videoId/instrumental.m4a",
      "The song without its vocals (AAC in MP4), with byte ranges. 404 until its prep status is Ready."
    ),
    trackEndpoint(
      "vocals",
      "/:videoId/vocals.m4a",
      "The song's vocals alone (AAC in MP4), with byte ranges. 404 until its prep status is Ready."
    ),
    HttpApiEndpoint.get("chart", "/:videoId/chart", {
      params: { videoId: SongId },
      query: { keyShift: Schema.optional(KeyShift) },
      success: Chart,
      error: KaraokeTrackNotReady
    }).annotate(
      OpenApi.Description,
      "The song's melody and word timing, its notes moved by `keyShift` semitones (default 0). 404 until its prep status is Ready."
    )
  )
  .prefix("/karaoke")
  .annotateMerge(
    OpenApi.annotations({
      title: "Karaoke",
      description: "Backing tracks with the vocals taken out, and the melody and word timing to sing them by"
    })
  ) {}
