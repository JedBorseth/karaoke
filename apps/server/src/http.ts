import { Api } from "@karaoke/api"
import { Effect, Layer } from "effect"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import { AudioSourceLive } from "./audio/audio.ts"
import { AudioStoreLive } from "./audio/audioStore.ts"
import { PrefetcherLive } from "./audio/prefetch.ts"
import { QueuePrefetchLive } from "./audio/queuePrefetch.ts"
import { AudioRoutes } from "./audio/routes.ts"
import { Queue } from "./Queue.ts"
import { Songs } from "./Songs.ts"

const SystemHandlers = HttpApiBuilder.group(Api, "system", (handlers) => handlers.handle("health", () => Effect.void))

const SongsHandlers = HttpApiBuilder.group(
  Api,
  "songs",
  Effect.fn(function* (handlers) {
    const songs = yield* Songs
    return handlers.handleAll({
      list: ({ query }) => songs.list(query.search),
      getById: ({ params }) => songs.getById(params.id),
      create: ({ payload }) => songs.create(payload)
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

/** Built once per server: the API handlers and the audio prefetcher share the same queue. */
const Services = Queue.layerMemory.pipe(Layer.provideMerge(Songs.layerMemory))

/** Every group's handlers, backed by fresh in-memory services. Tests use this directly. */
export const ApiHandlers = Layer.mergeAll(SystemHandlers, SongsHandlers, QueueHandlers).pipe(Layer.provide(Services))

/** The HttpApi routes alone, without docs or audio. Tests use this to serve the API in process. */
export const ApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(ApiHandlers))

const DocsRoute = HttpApiScalar.layer(Api, { path: "/docs" })

/**
 * YouTube audio: yt-dlp links, the disk cache and the prefetcher. Needs the
 * platform's FileSystem, Path and ChildProcessSpawner (NodeServices).
 */
const AudioLive = PrefetcherLive.pipe(Layer.provideMerge(AudioStoreLive), Layer.provideMerge(AudioSourceLive))

/** Downloads the queue's songs ahead of their turn. */
const QueueAudio = QueuePrefetchLive.pipe(Layer.provide(Services))

/** `/audio/:videoId` is a plain router route, outside the HttpApi contract (see audio/routes.ts). */
const AudioServing = Layer.mergeAll(AudioRoutes, QueueAudio).pipe(Layer.provide(AudioLive))

export const Routes = Layer.mergeAll(ApiRoutes, DocsRoute, AudioServing)
