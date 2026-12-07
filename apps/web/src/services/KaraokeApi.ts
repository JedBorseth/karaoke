import {
  Api,
  type Chart,
  type Enqueue,
  type EntryOnStage,
  type HighScores,
  type KaraokeTrackNotReady,
  type KeyChangeUnavailable,
  type Lyrics,
  type LyricsNotFound,
  type MusicVideo,
  type MusicVideoNotReady,
  type NoMusicVideo,
  type NothingOnStage,
  type NotSinging,
  type Party,
  type PlayerReport,
  type QueueEntry,
  type QueueEntryId,
  type QueueEntryNotFound,
  type QueueState,
  type RecordedTake,
  type SessionState,
  type Show,
  type ShowNotReady,
  type Song,
  type SongId,
  type SongNotFound,
  type TakeNotFinished,
  type TakeScores,
  type TooManySongs
} from "@karaoke/api"
import { Clock, Context, Data, Effect, Layer, Schedule, Stream } from "effect"
import { HttpApiClient } from "effect/http-api"
import { inLocalTime } from "../domain/Session.ts"

/** The server couldn't be reached or answered with something unexpected. */
export class ApiUnavailable extends Data.TaggedError("ApiUnavailable")<{ readonly message: string }> {}

const unavailable = (cause: { readonly message: string }) => new ApiUnavailable({ message: cause.message })

/** The host controls for whoever is on stage. */
export type StageControl = "pause" | "resume" | "skip" | "restart"

/**
 * The web app's view of the karaoke server, over the shared `Api` contract.
 * Queries and Commands capture this service, so views never touch HTTP.
 */
export class KaraokeApi extends Context.Service<
  KaraokeApi,
  {
    readonly searchSongs: (search: string) => Effect.Effect<ReadonlyArray<Song>, ApiUnavailable>
    readonly enqueue: (
      input: Enqueue
    ) => Effect.Effect<QueueEntry, SongNotFound | KeyChangeUnavailable | TooManySongs | ApiUnavailable>
    /** Sing a queued entry's song in another key (semitones from its own). */
    readonly setKey: (
      id: QueueEntryId,
      keyShift: number
    ) => Effect.Effect<QueueEntry, QueueEntryNotFound | EntryOnStage | KeyChangeUnavailable | ApiUnavailable>
    /**
     * The queue and the session on connect and after every change, with the
     * stage's times on this device's clock (`inLocalTime`). Reconnects on its
     * own, and the server resends the state when it does.
     */
    readonly queueChanges: Stream.Stream<QueueState>
    readonly controlStage: (
      control: StageControl
    ) => Effect.Effect<SessionState, NotSinging | NothingOnStage | ApiUnavailable>
    readonly moveEntry: (
      id: QueueEntryId,
      before: QueueEntryId | null
    ) => Effect.Effect<void, QueueEntryNotFound | ApiUnavailable>
    /** Takes an entry out of the queue. Already gone counts as done. */
    readonly removeEntry: (id: QueueEntryId) => Effect.Effect<void, ApiUnavailable>
    /** Tell the server how the TV's song is going. Retries briefly. */
    readonly reportPlayback: (report: PlayerReport) => Effect.Effect<void, ApiUnavailable>
    /** A catalog song's timed lyrics. */
    readonly lyrics: (videoId: SongId) => Effect.Effect<Lyrics, LyricsNotFound | SongNotFound | ApiUnavailable>
    /**
     * A song's melody and word timing, once its karaoke track is ready, its
     * notes moved by `keyShift` semitones (default 0).
     */
    readonly chart: (videoId: SongId, keyShift?: number) => Effect.Effect<Chart, KaraokeTrackNotReady | ApiUnavailable>
    /** What the TV's visuals are cued from, once the server has worked it out (after the backing track). */
    readonly show: (videoId: SongId) => Effect.Effect<Show, ShowNotReady | ApiUnavailable>
    /** The song's music video and where it lines up with the song, once the server has found it. */
    readonly musicVideo: (
      videoId: SongId
    ) => Effect.Effect<MusicVideo, MusicVideoNotReady | NoMusicVideo | ApiUnavailable>
    /** Keeps a take's scores in the score book, once its results show. */
    readonly recordScores: (scores: TakeScores) => Effect.Effect<RecordedTake, TakeNotFinished | ApiUnavailable>
    /** The high scores on connect and after every take kept. Reconnects on its own. */
    readonly scoreChanges: Stream.Stream<HighScores>
    /** The party code and join URL, for the TV's QR code. */
    readonly party: Effect.Effect<Party, ApiUnavailable>
  }
>()("karaoke/KaraokeApi") {
  /**
   * Calls the server at the page's own origin. Needs an `HttpClient`, which
   * the entry module provides (`FetchHttpClient` in the browser).
   */
  static readonly layerHttp = Layer.effect(
    KaraokeApi,
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(Api)
      const transport = {
        HttpClientError: (error: { readonly message: string }) => Effect.fail(unavailable(error)),
        SchemaError: (error: { readonly message: string }) => Effect.fail(unavailable(error))
      }
      const stageControls = {
        pause: () => client.session.pause().pipe(Effect.catchTags(transport)),
        resume: () => client.session.resume().pipe(Effect.catchTags(transport)),
        skip: () => client.session.skip().pipe(Effect.catchTags(transport)),
        restart: () => client.session.restart().pipe(Effect.catchTags(transport))
      }
      return KaraokeApi.of({
        searchSongs: (search) =>
          client.songs
            .list({ query: search.trim() === "" ? {} : { search: search.trim() } })
            .pipe(Effect.mapError(unavailable)),
        enqueue: (payload) =>
          client.queue.enqueue({ payload }).pipe(
            Effect.catchTags({
              CatalogUnavailable: (error) => Effect.fail(unavailable(error)),
              ...transport
            })
          ),
        queueChanges: Stream.unwrap(client.queue.events()).pipe(
          Stream.mapEffect((state) => Effect.map(Clock.currentTimeMillis, (now) => inLocalTime(state, now))),
          // Back off from 250ms, never waiting more than 5s between attempts.
          Stream.retry(Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")])),
          Stream.orDie
        ),
        setKey: (id, keyShift) =>
          client.queue.setKey({ params: { id }, payload: { keyShift } }).pipe(Effect.catchTags(transport)),
        controlStage: (control) => stageControls[control](),
        moveEntry: (id, before) =>
          client.queue.move({ params: { id }, payload: { before } }).pipe(Effect.catchTags(transport)),
        removeEntry: (id) =>
          client.queue.remove({ params: { id } }).pipe(
            Effect.catchTag("QueueEntryNotFound", () => Effect.void),
            Effect.mapError(unavailable)
          ),
        reportPlayback: (report) =>
          client.session
            .report({ payload: report })
            .pipe(
              Effect.asVoid,
              Effect.retry({ times: 3, schedule: Schedule.exponential("200 millis") }),
              Effect.mapError(unavailable)
            ),
        lyrics: (videoId) =>
          client.lyrics.getByVideoId({ params: { videoId } }).pipe(
            Effect.catchTags({
              CatalogUnavailable: (error) => Effect.fail(unavailable(error)),
              ...transport
            })
          ),
        chart: (videoId, keyShift = 0) =>
          client.karaoke
            .chart({ params: { videoId }, query: keyShift === 0 ? {} : { keyShift } })
            .pipe(Effect.catchTags(transport)),
        show: (videoId) => client.karaoke.show({ params: { videoId } }).pipe(Effect.catchTags(transport)),
        musicVideo: (videoId) => client.karaoke.musicVideo({ params: { videoId } }).pipe(Effect.catchTags(transport)),
        recordScores: (payload) =>
          client.scores.record({ payload }).pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.exponential("200 millis"),
              while: (e) => e._tag !== "TakeNotFinished"
            }),
            Effect.catchTags(transport)
          ),
        scoreChanges: Stream.unwrap(client.scores.events()).pipe(
          Stream.retry(Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")])),
          Stream.orDie
        ),
        party: client.party.get().pipe(Effect.mapError(unavailable))
      })
    })
  )
}
