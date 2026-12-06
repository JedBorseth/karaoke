import { Schema } from "effect"

export const VIDEO_ID_PATTERN = /^[\w-]{6,20}$/u

/** Branded YouTube video ID that uniquely identifies a catalog song. */
export const SongId = Schema.String.pipe(Schema.check(Schema.isPattern(VIDEO_ID_PATTERN)), Schema.brand("SongId"))
export type SongId = typeof SongId.Type

export const ArtistCredit = Schema.Struct({
  name: Schema.String,
  id: Schema.optional(Schema.String)
})
export type ArtistCredit = typeof ArtistCredit.Type

export const AlbumCredit = Schema.Struct({
  name: Schema.String,
  id: Schema.optional(Schema.String)
})
export type AlbumCredit = typeof AlbumCredit.Type

export class Song extends Schema.Class<Song>("Song")({
  videoId: SongId,
  title: Schema.String,
  artists: Schema.Array(ArtistCredit),
  album: Schema.optional(AlbumCredit),
  durationSeconds: Schema.optional(Schema.Number),
  artworkUrl: Schema.optional(Schema.String)
}) {}

export class SongNotFound extends Schema.TaggedError<SongNotFound>()(
  "SongNotFound",
  { id: SongId },
  { httpApiStatus: 404 }
) {}

export class CatalogUnavailable extends Schema.TaggedError<CatalogUnavailable>()(
  "CatalogUnavailable",
  { message: Schema.String },
  { httpApiStatus: 502 }
) {}
