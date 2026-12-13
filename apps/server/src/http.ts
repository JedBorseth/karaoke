import { Api, EntryOnStage, LyricsNotFound, onStage } from "@karaoke/api"
import { Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import { Loudness } from "./analysis/loudness.ts"
import { AudioSourceLive } from "./audio/audio.ts"
import { AudioStoreLive } from "./audio/audioStore.ts"
import { AfterDownload, DownloadFailed, PrefetcherLive } from "./audio/prefetch.ts"
import { QueuePrefetchLive } from "./audio/queuePrefetch.ts"
import { AudioRoutes } from "./audio/routes.ts"
import { Catalog } from "./catalog/index.ts"
import { Database } from "./db/Database.ts"
import { ChartLyrics } from "./karaoke/charts.ts"
import { HandCharts } from "./karaoke/handCharts.ts"
import { KaraokeJobs } from "./karaoke/jobs.ts"
import { KeyShifts, KeyShiftsLive } from "./karaoke/keyService.ts"
import { KaraokeHandlers } from "./karaoke/routes.ts"
import { KaraokePrep, KaraokePrepLive } from "./karaoke/service.ts"
import { Lrclib, queryOf } from "./lyrics/lrclib.ts"
import { TimedLyrics, TimedLyricsLive, TimedLyricsMemory } from "./lyrics/service.ts"
import { Party } from "./party/Party.ts"
import { PartyHandlers, PartyRoutes } from "./party/routes.ts"
import { Queue } from "./Queue.ts"
import { ScoresHandlers } from "./scores/routes.ts"
import { ScoreBook } from "./scores/ScoreBook.ts"
import { Session } from "./session/Session.ts"
import { VideoRoutes } from "./video/routes.ts"
import { VideoSearch } from "./video/search.ts"
import { MusicVideos, MusicVideosLayer } from "./video/service.ts"
import { VideoStoreLive } from "./video/store.ts"

const SystemHandlers = HttpApiBuilder.group(Api, "system", (handlers) => handlers.handle("health", () => Effect.void))

const SongsHandlers = HttpApiBuilder.group(
  Api,
  "songs",
  Effect.fn(function* (handlers) {
    const catalog = yield* Catalog
    return handlers.handleAll({
      list: ({ query }) => catalog.search(query.search),
      suggestions: ({ query }) => catalog.suggestions(query.q ?? ""),
      getById: ({ params }) => catalog.getById(params.id)
    })
  })
)

/** Needs `Queue`, `KaraokePrep`, `KeyShifts`, `Session` and `Party`. */
export const QueueHandlers = HttpApiBuilder.group(
  Api,
  "queue",
  Effect.fn(function* (handlers) {
    const queue = yield* Queue
    const prep = yield* KaraokePrep
    const keys = yield* KeyShifts
    const session = yield* Session
    const party = yield* Party
    // Another key needs a server that can render one.
    const checkKey = (keyShift: number | undefined) =>
      keyShift === undefined || keyShift === 0 ? Effect.void : keys.check
    return handlers.handleAll({
      // Each entry carries its song's prep status (vocal separation, then its
      // key change); the session's stream sends it too, "Preparing… 40%".
      list: () => queue.list.pipe(Effect.flatMap(prep.annotate), Effect.flatMap(keys.annotate)),
      events: () => Effect.succeed(session.watch),
      // A party guest may only have a few songs waiting at once.
      enqueue: ({ payload }) =>
        party.limitWaiting(queue.list, Effect.andThen(checkKey(payload.keyShift), queue.enqueue(payload))),
      next: () => queue.next,
      remove: ({ params }) => queue.remove(params.id),
      move: ({ params, payload }) => queue.move(params.id, payload.before),
      setKey: ({ params, payload }) =>
        Effect.gen(function* () {
          // The TV is already playing it (or about to) in the key it has.
          const { stage } = yield* session.state
          if (onStage(stage)?.id === params.id) return yield* new EntryOnStage({ id: params.id })
          yield* checkKey(payload.keyShift)
          return yield* queue.setKey(params.id, payload.keyShift)
        })
    })
  })
)

const SessionHandlers = HttpApiBuilder.group(
  Api,
  "session",
  Effect.fn(function* (handlers) {
    const session = yield* Session
    return handlers.handleAll({
      get: () => session.state,
      pause: () => session.pause,
      resume: () => session.resume,
      skip: () => session.skip,
      restart: () => session.restart,
      report: ({ payload }) => session.report(payload)
    })
  })
)

/** Needs `TimedLyrics` and `Catalog`; tests provide their own. */
export const LyricsHandlers = HttpApiBuilder.group(
  Api,
  "lyrics",
  Effect.fn(function* (handlers) {
    const lyrics = yield* TimedLyrics
    const catalog = yield* Catalog
    // Only LyricsNotFound is a 404; upstream LRCLIB failures and timeouts become 500s.
    const lookupOrDie = (query: Parameters<typeof lyrics.lookup>[0]) =>
      lyrics.lookup(query).pipe(
        Effect.catchTags({
          LrclibError: Effect.die,
          TimeoutError: Effect.die
        })
      )
    return handlers.handleAll({
      lookup: ({ query }) => lookupOrDie(query),
      getByVideoId: ({ params }) =>
        Effect.gen(function* () {
          const song = yield* catalog.getById(params.videoId)
          const maybeQuery = queryOf(song)
          if (Option.isNone(maybeQuery)) {
            return yield* new LyricsNotFound({ title: song.title, artist: song.artists[0]?.name ?? "" })
          }
          return yield* lookupOrDie(maybeQuery.value)
        })
    })
  })
)

const AllHandlers = Layer.mergeAll(
  SystemHandlers,
  SongsHandlers,
  QueueHandlers,
  SessionHandlers,
  LyricsHandlers,
  KaraokeHandlers,
  ScoresHandlers,
  PartyHandlers
).pipe(Layer.provide(Session.layer))

/** No-network, in-memory lyrics stub for tests that don't exercise `/lyrics`. */
const LyricsStub = TimedLyricsMemory.pipe(
  Layer.provide(Layer.succeed(Lrclib, { fetchTimedLines: () => Effect.succeed(Option.none()) }))
)

/**
 * Every group's handlers, backed by an in-memory Queue and score book,
 * no-network lyrics stub, no vocal separation and no party code, requiring a
 * `Catalog` layer so tests can supply an in-memory catalog directly.
 */
const handlersWith = (party: Layer.Layer<Party>) =>
  Layer.mergeAll(
    SystemHandlers,
    SongsHandlers,
    Layer.mergeAll(QueueHandlers, SessionHandlers, ScoresHandlers).pipe(Layer.provide(Session.layer)),
    LyricsHandlers.pipe(Layer.provide(LyricsStub)),
    KaraokeHandlers,
    PartyHandlers
  ).pipe(
    Layer.provide(party),
    Layer.provide(Queue.layerMemory),
    Layer.provide(KaraokePrep.layerNone),
    Layer.provide(KeyShifts.layerNone),
    Layer.provide(MusicVideos.layerNone),
    Layer.provide(ScoreBook.layer.pipe(Layer.provide(Database.layerMemory)))
  )

export const ApiHandlers = handlersWith(Party.layerOff)

/**
 * The HttpApi routes alone, backed by the in-memory catalog, without docs or
 * audio. Tests (such as apps/web) use this to serve the API in process.
 */
export const ApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
  Layer.provide(ApiHandlers),
  Layer.provide(Catalog.layerMemory)
)

/**
 * `ApiRoutes` behind the party code gate with `code`, plus `/join`, for
 * tests. The gate is global, so routes merged next to it are gated too.
 */
export const PartyApiRoutes = (code: string) => {
  const party = Party.layerCode(code)
  return Layer.mergeAll(
    HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(handlersWith(party))),
    PartyRoutes
  ).pipe(Layer.provide(party), Layer.provide(Catalog.layerMemory))
}

/** Real lyrics service: SQLite cache in `KARAOKE_DATA_DIR`, backed by LRCLIB over fetch. */
const LyricsLive = TimedLyricsLive.pipe(Layer.provide(Lrclib.layer), Layer.provide(FetchHttpClient.layer))

const ServerApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(AllHandlers))

const DocsRoute = HttpApiScalar.layer(Api, { path: "/docs" })

/** The prefetcher tells vocal separation when each song lands, or fails to. */
const PrefetchHooks = Layer.mergeAll(
  Layer.effect(AfterDownload)(Effect.map(KaraokePrep, (prep) => prep.afterDownload)),
  Layer.effect(DownloadFailed)(Effect.map(KaraokePrep, (prep) => prep.downloadFailed))
)

/**
/**
 * YouTube audio: yt-dlp links, the disk cache and the prefetcher, the vocal
 * separation and charting of the queue's songs once they are downloaded, and
 * their key changes, taking turns (`KaraokeJobs`), and their music videos
 * (`video/`). Needs the `Queue`,
 * `Catalog`, `TimedLyrics` and the platform's FileSystem, Path and
 * ChildProcessSpawner (NodeServices).
 */
const AudioLive = PrefetcherLive.pipe(
  Layer.provide(PrefetchHooks),
  Layer.provideMerge(KeyShiftsLive),
  Layer.provideMerge(
    KaraokePrepLive.pipe(
      Layer.provide(ChartLyrics.layer),
      Layer.provide(HandCharts.layer.pipe(Layer.provide(FetchHttpClient.layer)))
    )
  ),
  Layer.provideMerge(KaraokeJobs.layer),
  Layer.provideMerge(MusicVideosLayer.pipe(Layer.provide(VideoSearch.layer))),
  Layer.provideMerge(VideoStoreLive),
  Layer.provideMerge(AudioStoreLive),
  Layer.provideMerge(AudioSourceLive)
)

/**
 * `/audio/:videoId`, `/audio/:videoId/loudness` and `/video/:musicVideoId` are plain router routes, outside the
 * HttpApi contract (see audio/routes.ts).
 */
const AudioServing = Layer.mergeAll(AudioRoutes, VideoRoutes, QueuePrefetchLive).pipe(Layer.provide(Loudness.layer))

/**
 * Full server routes. Shares one SQLite-backed `Queue` and `ScoreBook` (in `KARAOKE_DATA_DIR`),
 * one `KaraokePrep` and one lyrics cache across the HTTP handlers (and their
 * one `Session`), `QueuePrefetchLive` and vocal separation; requires
 * `Catalog` and Node services. With `KARAOKE_PARTY_CODE` set, the party code
 * gate guards every route, the web app's too (party/routes.ts).
 */
export const Routes = Layer.mergeAll(ServerApiRoutes, DocsRoute, AudioServing, PartyRoutes).pipe(
  Layer.provide(Party.layer),
  Layer.provide(AudioLive),
  Layer.provide(LyricsLive),
  Layer.provide(Layer.mergeAll(Queue.layerSqlite, ScoreBook.layer)),
  Layer.provide(Database.layer)
)
