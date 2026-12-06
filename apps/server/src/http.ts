import { Api } from "@karaoke/api"
import { Effect, Layer } from "effect"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import { Loudness } from "./analysis/loudness.ts"
import { AudioSourceLive } from "./audio/audio.ts"
import { AudioStoreLive } from "./audio/audioStore.ts"
import { PrefetcherLive } from "./audio/prefetch.ts"
import { QueuePrefetchLive } from "./audio/queuePrefetch.ts"
import { AudioRoutes } from "./audio/routes.ts"
import { Catalog } from "./catalog/index.ts"
import { Queue } from "./Queue.ts"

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

const QueueHandlers = HttpApiBuilder.group(
  Api,
  "queue",
  Effect.fn(function* (handlers) {
    const queue = yield* Queue
    return handlers.handleAll({
      list: () => queue.list,
      events: () => Effect.succeed(queue.watch),
      enqueue: ({ payload }) => queue.enqueue(payload),
      next: () => queue.next,
      remove: ({ params }) => queue.remove(params.id)
    })
  })
)

const AllHandlers = Layer.mergeAll(SystemHandlers, SongsHandlers, QueueHandlers)

/**
 * Every group's handlers, backed by an in-memory Queue and requiring a `Catalog`
 * layer so tests can supply an in-memory catalog directly.
 */
export const ApiHandlers = AllHandlers.pipe(Layer.provide(Queue.layerMemory))

/**
 * The HttpApi routes alone, backed by the in-memory catalog, without docs or
 * audio. Tests (such as apps/web) use this to serve the API in process.
 */
export const ApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
  Layer.provide(ApiHandlers),
  Layer.provide(Catalog.layerMemory)
)

const ServerApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(AllHandlers))

const DocsRoute = HttpApiScalar.layer(Api, { path: "/docs" })

/**
 * YouTube audio: yt-dlp links, the disk cache and the prefetcher. Needs the
 * platform's FileSystem, Path and ChildProcessSpawner (NodeServices).
 */
const AudioLive = PrefetcherLive.pipe(Layer.provideMerge(AudioStoreLive), Layer.provideMerge(AudioSourceLive))

/** `/audio/:videoId` and `/audio/:videoId/loudness` are plain router routes, outside the HttpApi contract (see audio/routes.ts). */
const AudioServing = Layer.mergeAll(AudioRoutes, QueuePrefetchLive).pipe(
  Layer.provide(AudioLive),
  Layer.provide(Loudness.layer)
)

/**
 * Full server routes. Shares one `Queue.layerMemory` across the HTTP handlers
 * and `QueuePrefetchLive`; requires `Catalog` and Node services.
 */
export const Routes = Layer.mergeAll(ServerApiRoutes, DocsRoute, AudioServing).pipe(Layer.provide(Queue.layerMemory))
