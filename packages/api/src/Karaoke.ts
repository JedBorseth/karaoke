import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { MusicVideo, MusicVideoNotReady, NoMusicVideo } from "./MusicVideo.ts"
import { Show, ShowNotReady } from "./Show.ts"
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
 * - `ChangingKey`: the entry asked for another key (`QueueEntry.keyShift`),
 *   and its backing track is being moved there; `progress` goes from 0 to 1
 *   (0 while it waits its turn). Ready to sing once it is done.
 * - `KeyFailed`: moving the backing track to the entry's key failed or this
 *   server can't (`message` says why); the song plays in its original key.
 */
export const PrepStatus = Schema.Union([
  Schema.TaggedStruct("Downloading", {}),
  Schema.TaggedStruct("Queued", {}),
  Schema.TaggedStruct("Separating", {
    progress: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
  }),
  Schema.TaggedStruct("Ready", {}),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
  Schema.TaggedStruct("Unavailable", { message: Schema.String }),
  Schema.TaggedStruct("ChangingKey", {
    progress: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
  }),
  Schema.TaggedStruct("KeyFailed", { message: Schema.String })
])
export type PrepStatus = typeof PrepStatus.Type

/** The song has no karaoke track yet: its prep status is not `Ready`. */
export class KaraokeTrackNotReady extends Schema.TaggedError<KaraokeTrackNotReady>()(
  "KaraokeTrackNotReady",
  { videoId: SongId },
  { httpApiStatus: 404 }
) {}

/** The most a song can be moved up or down, in semitones. */
export const MAX_KEY_SHIFT = 6

/**
 * A key change, in whole semitones: positive moves the song up, negative
 * down, 0 is the song's own key. A song can move half an octave either way,
 * tempo unchanged.
 */
export const KeyShift = Schema.Int.check(Schema.isBetween({ minimum: -MAX_KEY_SHIFT, maximum: MAX_KEY_SHIFT }))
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
  lines: Schema.Array(ChartLine),
  /**
   * Who charted the song by hand, when its notes and words are a person's
   * UltraStar chart rather than heard in the vocals: the chart's creator, or
   * where it came from.
   */
  madeBy: Schema.optional(Schema.String)
})
export type Chart = typeof Chart.Type

/** A key shift in a path: `-3`, `2` or `+2`, never 0 (the unshifted track has its own URL). */
export const KeyShiftParam = Schema.NumberFromString.pipe(
  Schema.decodeTo(KeyShift.check(Schema.makeFilter((n) => n !== 0, { expected: "a key shift other than 0" })))
)

/** That song has no backing track in that key yet: its prep status is not `Ready` (or it failed). */
export class ShiftedTrackNotReady extends Schema.TaggedError<ShiftedTrackNotReady>()(
  "ShiftedTrackNotReady",
  { videoId: SongId, keyShift: KeyShift },
  { httpApiStatus: 404 }
) {}

/** This server can't change keys: its ffmpeg has no `rubberband` filter. */
export class KeyChangeUnavailable extends Schema.TaggedError<KeyChangeUnavailable>()(
  "KeyChangeUnavailable",
  { message: Schema.String },
  { httpApiStatus: 409 }
) {}

const trackEndpoint = <const Name extends string>(name: Name, path: `/${string}`, description: string) =>
  HttpApiEndpoint.get(name, path, {
    params: { videoId: SongId },
    // Browsers ask for byte ranges to seek; the answer is then 206 (or 416).
    headers: { range: Schema.optional(Schema.String) },
    success: HttpApiSchema.StreamUint8Array({ contentType: "audio/mp4" }),
    error: KaraokeTrackNotReady
  }).annotate(OpenApi.Description, description)

const shiftedEndpoint = <const Name extends string>(name: Name, path: `/${string}`, description: string) =>
  HttpApiEndpoint.get(name, path, {
    params: { videoId: SongId, keyShift: KeyShiftParam },
    headers: { range: Schema.optional(Schema.String) },
    success: HttpApiSchema.StreamUint8Array({ contentType: "audio/mp4" }),
    error: ShiftedTrackNotReady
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
    ),
    HttpApiEndpoint.get("show", "/:videoId/show", {
      params: { videoId: SongId },
      success: Show,
      error: ShowNotReady
    }).annotate(
      OpenApi.Description,
      "What the TV's visuals are cued from: the song's beats, drum hits, each stem's energy, its harmony, " +
        "sections and big moments. Worked out after its backing track is made; 404 until then."
    ),
    HttpApiEndpoint.get("musicVideo", "/:videoId/video", {
      params: { videoId: SongId },
      success: MusicVideo,
      error: [MusicVideoNotReady, NoMusicVideo]
    }).annotate(
      OpenApi.Description,
      "The song's official music video and where it lines up with the song, for the TV to play muted " +
        "behind the lyrics (its picture at `GET /video/:musicVideoId`). MusicVideoNotReady while the server " +
        "is still finding or lining it up; NoMusicVideo when the song has none that fits."
    ),
    shiftedEndpoint(
      "shiftedInstrumental",
      "/:videoId/keys/:keyShift/instrumental.m4a",
      "The instrumental moved `keyShift` semitones (-6 to 6, not 0), tempo unchanged, with byte ranges. " +
        "Rendered for queue entries that ask for that key; 404 until the entry's prep status is Ready."
    ),
    shiftedEndpoint(
      "shiftedOriginal",
      "/:videoId/keys/:keyShift/original.m4a",
      "The original song (vocals and all) moved `keyShift` semitones, for songs without an instrumental " +
        "(no separation model, or separating failed). 404 until rendered."
    )
  )
  .prefix("/karaoke")
  .annotateMerge(
    OpenApi.annotations({
      title: "Karaoke",
      description: "Backing tracks with the vocals taken out, and the melody and word timing to sing them by"
    })
  ) {}
