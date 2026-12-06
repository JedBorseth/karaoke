import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { CatalogUnavailable, Song, SongId, SongNotFound } from "./Song.ts"

export class SongsApi extends HttpApiGroup.make("songs")
  .add(
    HttpApiEndpoint.get("list", "/", {
      query: { search: Schema.optional(Schema.String) },
      success: Schema.Array(Song),
      error: CatalogUnavailable
    }),
    HttpApiEndpoint.get("suggestions", "/suggestions", {
      query: { q: Schema.optional(Schema.String) },
      success: Schema.Array(Schema.String),
      error: CatalogUnavailable
    }),
    HttpApiEndpoint.get("getById", "/:id", {
      params: { id: SongId },
      success: Song,
      error: [SongNotFound, CatalogUnavailable]
    })
  )
  .prefix("/songs")
  .annotateMerge(OpenApi.annotations({ title: "Songs", description: "Song catalog" })) {}
