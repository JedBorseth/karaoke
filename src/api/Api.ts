// The API definition is shared by the server and any typed clients
// (e.g. a future web or mobile frontend), so keep server code out of here.

import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { Enqueue, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound } from "../domain/Queue.ts"
import { CreateSong, Song, SongId, SongNotFound } from "../domain/Song.ts"

export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", {
    success: HttpApiSchema.NoContent
  })
) {}

export class SongsApi extends HttpApiGroup.make("songs")
  .add(
    HttpApiEndpoint.get("list", "/", {
      query: { search: Schema.optional(Schema.String) },
      success: Schema.Array(Song)
    }),
    HttpApiEndpoint.get("getById", "/:id", {
      params: { id: SongId },
      success: Song,
      error: SongNotFound
    }),
    HttpApiEndpoint.post("create", "/", {
      payload: CreateSong,
      success: Song
    })
  )
  .prefix("/songs")
  .annotateMerge(OpenApi.annotations({ title: "Songs", description: "Song catalog" })) {}

export class QueueApi extends HttpApiGroup.make("queue")
  .add(
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(QueueEntry)
    }),
    HttpApiEndpoint.post("enqueue", "/", {
      payload: Enqueue,
      success: QueueEntry,
      error: SongNotFound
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
  .annotateMerge(OpenApi.annotations({ title: "Karaoke API" })) {}
