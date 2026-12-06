// The API definition is shared by the server and any typed clients
// (e.g. a future web or mobile frontend), so keep server code out of here.

import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { LyricsApi } from "./Lyrics.ts"
import { Enqueue, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound } from "./Queue.ts"
import { CatalogUnavailable, SongNotFound } from "./Song.ts"
import { SongsApi } from "./SongsApi.ts"

export { SongsApi }

export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", {
    success: HttpApiSchema.NoContent
  })
) {}

export class QueueApi extends HttpApiGroup.make("queue")
  .add(
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(QueueEntry)
    }),
    // Server-sent events: the whole queue once on connect, then again after
    // every change. Clients replace their copy with each event.
    HttpApiEndpoint.get("events", "/events", {
      success: HttpApiSchema.StreamSse({ data: Schema.Array(QueueEntry), keepAlive: "20 seconds" })
    }),
    HttpApiEndpoint.post("enqueue", "/", {
      payload: Enqueue,
      success: QueueEntry,
      error: [SongNotFound, CatalogUnavailable]
    }),
    HttpApiEndpoint.post("next", "/next", {
      success: QueueEntry,
      error: QueueEmpty
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: QueueEntryId },
      success: HttpApiSchema.NoContent,
      error: QueueEntryNotFound
    })
  )
  .prefix("/queue")
  .annotateMerge(OpenApi.annotations({ title: "Queue", description: "Singer queue for the current session" })) {}

export class Api extends HttpApi.make("karaoke-api")
  .add(SystemApi)
  .add(SongsApi)
  .add(QueueApi)
  .add(LyricsApi)
  .annotateMerge(OpenApi.annotations({ title: "Karaoke API" })) {}
