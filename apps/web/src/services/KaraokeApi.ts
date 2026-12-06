import {
  Api,
  type Enqueue,
  type Lyrics,
  type LyricsNotFound,
  type QueueEntry,
  type QueueEntryId,
  type Song,
  type SongId,
  type SongNotFound
} from "@karaoke/api"
import { Context, Data, Effect, Layer, Schedule, Stream } from "effect"
import { HttpApiClient } from "effect/http-api"

/** The server couldn't be reached or answered with something unexpected. */
export class ApiUnavailable extends Data.TaggedError("ApiUnavailable")<{ readonly message: string }> {}

const unavailable = (cause: { readonly message: string }) => new ApiUnavailable({ message: cause.message })

/**
 * The web app's view of the karaoke server, over the shared `Api` contract.
 * Queries and Commands capture this service, so views never touch HTTP.
 */
export class KaraokeApi extends Context.Service<
  KaraokeApi,
  {
    readonly searchSongs: (search: string) => Effect.Effect<ReadonlyArray<Song>, ApiUnavailable>
    readonly enqueue: (input: Enqueue) => Effect.Effect<QueueEntry, SongNotFound | ApiUnavailable>
    /**
     * The whole queue on connect and after every change. Reconnects on its
     * own, and the server resends the queue when it does.
     */
    readonly queueChanges: Stream.Stream<ReadonlyArray<QueueEntry>>
    /** Takes an entry out of the queue. Already gone counts as done. */
    readonly removeEntry: (id: QueueEntryId) => Effect.Effect<void, ApiUnavailable>
    /** A catalog song's timed lyrics. */
    readonly lyrics: (videoId: SongId) => Effect.Effect<Lyrics, LyricsNotFound | SongNotFound | ApiUnavailable>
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
      return KaraokeApi.of({
        searchSongs: (search) =>
          client.songs
            .list({ query: search.trim() === "" ? {} : { search: search.trim() } })
            .pipe(Effect.mapError(unavailable)),
        enqueue: (payload) =>
          client.queue.enqueue({ payload }).pipe(
            Effect.catchTags({
              CatalogUnavailable: (error) => Effect.fail(unavailable(error)),
              HttpClientError: (error) => Effect.fail(unavailable(error)),
              SchemaError: (error) => Effect.fail(unavailable(error))
            })
          ),
        queueChanges: Stream.unwrap(client.queue.events()).pipe(
          // Back off from 250ms, never waiting more than 5s between attempts.
          Stream.retry(Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")])),
          Stream.orDie
        ),
        removeEntry: (id) =>
          client.queue.remove({ params: { id } }).pipe(
            Effect.catchTag("QueueEntryNotFound", () => Effect.void),
            Effect.mapError(unavailable)
          ),
        lyrics: (videoId) =>
          client.lyrics.getByVideoId({ params: { videoId } }).pipe(
            Effect.catchTags({
              CatalogUnavailable: (error) => Effect.fail(unavailable(error)),
              HttpClientError: (error) => Effect.fail(unavailable(error)),
              SchemaError: (error) => Effect.fail(unavailable(error))
            })
          )
      })
    })
  )
}
