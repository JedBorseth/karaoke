import { Effect, Layer } from "effect"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import { Api } from "../api/Api.ts"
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
      enqueue: ({ payload }) => queue.enqueue(payload),
      next: () => queue.next,
      remove: ({ params }) => queue.remove(params.id)
    })
  })
)

const Services = Queue.layerMemory.pipe(Layer.provideMerge(Songs.layerMemory))

/** Every group's handlers, backed by fresh in-memory services. Tests use this directly. */
export const ApiHandlers = Layer.mergeAll(SystemHandlers, SongsHandlers, QueueHandlers).pipe(Layer.provide(Services))

const ApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(ApiHandlers))

const DocsRoute = HttpApiScalar.layer(Api, { path: "/docs" })

export const Routes = Layer.mergeAll(ApiRoutes, DocsRoute)
