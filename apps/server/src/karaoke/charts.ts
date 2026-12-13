import { type LyricLine, SongId } from "@karaoke/api"
import { Context, Effect, Layer, Option, Result, Schema } from "effect"
import { Catalog } from "../catalog/index.ts"
import { MATCHER_VERSION, plainTitle, queryOf } from "../lyrics/lrclib.ts"
import { TimedLyrics } from "../lyrics/service.ts"
import type { KaraokeCache } from "./cache.ts"
import { chartOf, type SongChart, SongChartSchema } from "./chart.ts"
import { LETTERS_FILE, type Letters, lettersFrom } from "./letters.ts"
import { type HeardNotes, heardNotesFrom, NOTES_FILE, noteSourceOf } from "./noteModel.ts"
import { isCurrentTracker, type PitchTrack, pitchTrackOf } from "./track.ts"

/*
 * Each made track's chart, kept beside it as `chart.json`, its words lined
 * up with the singing when the track has `letters.json` (`align.ts`). The
 * prep worker makes it as soon as the vocals are out (so it is ready with
 * the song); asking for a chart that isn't there makes it then. It is made
 * again when the charting changes (`CHART_VERSION`), and a chart made
 * without lyrics a week later, as LRCLIB keeps growing, or as soon as the
 * lyrics matcher changes (`MATCHER_VERSION`), as it may find them now. When
 * the lyrics can't be looked up just now (LRCLIB down), the chart is
 * answered with its notes alone and not kept, so the next ask tries again.
 *
 * A track whose pitch was tracked by YIN (before SwiftF0) has its vocals
 * tracked again first (`repitch`), when the store is given a way to: a few
 * seconds, once a song. If that fails, it is charted from the YIN track.
 *
 * A song with a hand-made UltraStar chart that fits it is charted from that
 * instead (`handChart`, `handChart.ts`): its notes and words are a person's.
 *
 * The notes are the note model's (`noteModel.ts`) when the store is given a
 * way to hear them (`hearNotes`): about a second and a half a song, once,
 * kept as `notes.json`. If that fails, the rules chart them.
 */

/** Changes when charts come out differently, so kept ones are made again. */
export const CHART_VERSION = 7

export const CHART_FILE = "chart.json"
export const PITCH_FILE = "pitch.json"

/** A chart made without lyrics is made again after this long. */
export const LYRICS_RETRY_MS = 7 * 24 * 60 * 60 * 1000

/** The lyrics a chart is timed to. */
export class ChartLyrics extends Context.Service<
  ChartLyrics,
  {
    /** A song's timed lyric lines; none when it has none. Failing means they couldn't be looked up just now. */
    readonly lines: (videoId: string) => Effect.Effect<Option.Option<ReadonlyArray<LyricLine>>, string>
    /** A song's title as it is sung, without its video's labels ("Mr. Brightside", not "… (Official Video)"). */
    readonly title: (videoId: string) => Effect.Effect<Option.Option<string>>
  }
>()("karaoke/ChartLyrics") {
  /** The lines `GET /lyrics/:videoId` answers: the catalog's song, looked up on LRCLIB. Needs `Catalog` and `TimedLyrics`. */
  static readonly layer = Layer.effect(ChartLyrics)(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      const lyrics = yield* TimedLyrics
      const isSongId = Schema.is(SongId)
      return ChartLyrics.of({
        lines: (videoId) =>
          Effect.gen(function* () {
            if (!isSongId(videoId)) return Option.none()
            const query = queryOf(yield* catalog.getById(videoId))
            if (Option.isNone(query)) return Option.none()
            return Option.some((yield* lyrics.lookup(query.value)).lines)
          }).pipe(
            Effect.catchTags({
              SongNotFound: () => Effect.succeedNone,
              LyricsNotFound: () => Effect.succeedNone
            }),
            Effect.mapError((error) => `${error._tag}: ${error.message}`)
          ),
        title: (videoId) =>
          isSongId(videoId)
            ? catalog.getById(videoId).pipe(
                Effect.map((song) => Option.some(plainTitle(song.title, song.artists[0]?.name))),
                Effect.orElseSucceed(() => Option.none<string>())
              )
            : Effect.succeedNone
      })
    })
  )

  /** No lyrics for any song: charts of notes alone. */
  static readonly layerNone = Layer.succeed(ChartLyrics)(
    ChartLyrics.of({ lines: () => Effect.succeedNone, title: () => Effect.succeedNone })
  )
}

const StoredChart = Schema.Struct({
  version: Schema.Number,
  madeAt: Schema.Number,
  hasLyrics: Schema.Boolean,
  /** The lyrics matcher that looked for its lyrics; charts from before it was kept count as 0. */
  matcher: Schema.optional(Schema.Number),
  chart: SongChartSchema
})
type StoredChart = typeof StoredChart.Type
const StoredJson = Schema.fromJsonString(Schema.toCodecJson(StoredChart))
const decodeStored = Schema.decodeUnknownOption(StoredJson)
const encodeStored = Schema.encodeSync(StoredJson)

/** Notes' times and pitches are kept to the millisecond and the cent: plenty, and a third of the size. */
const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places

const compact = (chart: SongChart): SongChart => ({
  ...(chart.madeBy === undefined ? {} : { madeBy: chart.madeBy }),
  tuning: round(chart.tuning, 3),
  low: round(chart.low, 2),
  high: round(chart.high, 2),
  notes: chart.notes.map((note) => ({
    startSeconds: round(note.startSeconds, 3),
    endSeconds: round(note.endSeconds, 3),
    midi: round(note.midi, 2)
  })),
  lines: chart.lines.map((line) => ({
    ...line,
    startSeconds: round(line.startSeconds, 3),
    endSeconds: round(line.endSeconds, 3),
    words: line.words.map((word) => ({
      ...word,
      startSeconds: round(word.startSeconds, 3),
      endSeconds: round(word.endSeconds, 3)
    }))
  }))
})

/** `chart.json`'s text. */
export const chartText = (chart: SongChart, hasLyrics: boolean, madeAt: number): string =>
  encodeStored({ version: CHART_VERSION, madeAt, hasLyrics, matcher: MATCHER_VERSION, chart: compact(chart) })

/** Whether a kept chart can be used as it is at `now`. */
export const isCurrentChart = (stored: StoredChart, now: number): boolean =>
  stored.version === CHART_VERSION &&
  (stored.hasLyrics || ((stored.matcher ?? 0) >= MATCHER_VERSION && now - stored.madeAt < LYRICS_RETRY_MS))

/** The kept chart in `text`, if it is current at `now`. */
export const keptChart = (text: string, now: number): Option.Option<SongChart> =>
  Option.map(
    Option.filter(decodeStored(text), (stored) => isCurrentChart(stored, now)),
    (stored) => stored.chart
  )

export interface ChartStore {
  /** The song's chart in its own key: kept, or made now. None until its track is made. */
  readonly chart: (videoId: string) => Effect.Effect<Option.Option<SongChart>>
  /** Makes the song's chart again now, as when what it is made from changed (its letters heard again). */
  readonly remake: (videoId: string) => Effect.Effect<Option.Option<SongChart>>
}

export const makeChartStore = (
  cache: KaraokeCache,
  lyricsOf: ChartLyrics["Service"]["lines"],
  now: () => number,
  /** Tracks a made track's vocals again with the current pitch tracker, into its `pitch.json`. */
  repitch?: (videoId: string) => Effect.Effect<void, string>,
  /** Hears a made track's notes with the note model (`noteModel.ts`), into its `notes.json`. */
  hearNotes?: (videoId: string) => Effect.Effect<void, string>,
  /**
   * The song's chart from a hand-made chart that fits it (`handChart.ts`), or
   * none. Failing means the charts couldn't be looked up just now.
   */
  handChart?: (videoId: string) => Effect.Effect<Option.Option<SongChart>, string>
): ChartStore => {
  const readTrack = (videoId: string) => Effect.map(cache.readText(videoId, PITCH_FILE), Option.map(pitchTrackOf))

  /** The song's pitch track, tracked again first when an older tracker heard it. */
  const trackOf = (videoId: string) =>
    Effect.gen(function* () {
      const read = yield* readTrack(videoId)
      if (Option.isNone(read) || Option.isNone(read.value)) return read
      if (repitch === undefined || isCurrentTracker(read.value.value)) return read
      const tracked = yield* Effect.result(repitch(videoId))
      if (tracked._tag === "Failure") {
        yield* Effect.logWarning(
          "Tracking the pitch again failed; charting from the old track",
          videoId,
          tracked.failure
        )
        return read
      }
      const again = yield* readTrack(videoId)
      return Option.isSome(again) && Option.isSome(again.value) ? again : read
    })

  /**
   * What the note model heard in the song, heard now when it hasn't been, or
   * was from another pitch track, other letters or by another model. None
   * without the model, or when it fails: the rules chart the notes.
   */
  const heardNotesOf = (videoId: string, track: PitchTrack, letters: Letters | null) =>
    Effect.gen(function* () {
      if (hearNotes === undefined) return null
      const source = noteSourceOf(track, letters)
      const read = Effect.map(cache.readText(videoId, NOTES_FILE), (text) =>
        Option.getOrNull(Option.flatMap(text, (kept) => heardNotesFrom(kept, source)))
      )
      const kept: HeardNotes | null = yield* read
      if (kept !== null) return kept
      const heard = yield* Effect.result(hearNotes(videoId))
      if (heard._tag === "Failure") {
        yield* Effect.logWarning("Hearing the notes failed; charting them by the rules", videoId, heard.failure)
        return null
      }
      return yield* read
    })

  const make = (videoId: string) =>
    Effect.gen(function* () {
      const maybeRead = yield* trackOf(videoId)
      if (Option.isNone(maybeRead)) return Option.none<SongChart>()
      const maybeTrack: Option.Option<PitchTrack> = maybeRead.value
      if (Option.isNone(maybeTrack)) {
        yield* Effect.logWarning(`The song's ${PITCH_FILE} is unreadable; it has no chart`, videoId)
        return Option.none<SongChart>()
      }
      const hand = handChart === undefined ? undefined : yield* Effect.result(handChart(videoId))
      if (hand !== undefined && Result.isSuccess(hand) && Option.isSome(hand.success)) {
        const chart = compact(hand.success.value)
        yield* cache
          .writeText(videoId, CHART_FILE, chartText(chart, chart.lines.length > 0, now()))
          .pipe(Effect.catch((message) => Effect.logWarning("Couldn't keep the song's chart", videoId, message)))
        return Option.some(chart)
      }
      if (hand !== undefined && Result.isFailure(hand)) {
        yield* Effect.logWarning(
          "Hand-made charts couldn't be looked up; charting from the vocals",
          videoId,
          hand.failure
        )
      }
      const lyrics = yield* Effect.result(lyricsOf(videoId))
      const lines = Result.isSuccess(lyrics) ? Option.getOrNull(lyrics.success) : null
      // What the alignment model heard, when it ran: the words are lined up with it.
      const letters = Option.getOrNull(Option.flatMap(yield* cache.readText(videoId, LETTERS_FILE), lettersFrom))
      const heardNotes = yield* heardNotesOf(videoId, maybeTrack.value, letters)
      const chart = compact(chartOf(maybeTrack.value, lines, letters, heardNotes))
      // Kept only when the lyrics and the hand-made charts were looked up: else the next ask tries again.
      if (Result.isSuccess(lyrics) && (hand === undefined || Result.isSuccess(hand))) {
        yield* cache
          .writeText(videoId, CHART_FILE, chartText(chart, lines !== null, now()))
          .pipe(Effect.catch((message) => Effect.logWarning("Couldn't keep the song's chart", videoId, message)))
      } else if (Result.isFailure(lyrics)) {
        yield* Effect.logWarning("Charting without lyrics for now: they couldn't be looked up", videoId, lyrics.failure)
      }
      return Option.some(chart)
    }).pipe(Effect.withSpan("ChartStore.make", { attributes: { videoId } }))

  return {
    chart: (videoId) =>
      Effect.gen(function* () {
        const kept = Option.flatMap(yield* cache.readText(videoId, CHART_FILE), (text) => keptChart(text, now()))
        return Option.isSome(kept) ? kept : yield* make(videoId)
      }),
    remake: make
  }
}
