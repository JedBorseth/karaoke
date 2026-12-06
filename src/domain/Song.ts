import { Schema } from "effect"

export const SongId = Schema.String.pipe(Schema.brand("SongId"))
export type SongId = typeof SongId.Type

export class Song extends Schema.Class<Song>("Song")({
  id: SongId,
  title: Schema.String,
  artist: Schema.String,
  durationSeconds: Schema.Number,
  /** Where the backing track lives (file path, URL, etc). */
  trackUrl: Schema.optional(Schema.String)
}) {}

export const CreateSong = Schema.Struct({
  title: Schema.String,
  artist: Schema.String,
  durationSeconds: Schema.Number,
  trackUrl: Schema.optional(Schema.String)
})
export type CreateSong = typeof CreateSong.Type

export class SongNotFound extends Schema.TaggedError<SongNotFound>()(
  "SongNotFound",
  { id: SongId },
  { httpApiStatus: 404 }
) {}
