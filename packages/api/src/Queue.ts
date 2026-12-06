import { Schema } from "effect"
import { PrepStatus } from "./Karaoke.ts"
import { Song, SongId } from "./Song.ts"

export const QueueEntryId = Schema.String.pipe(Schema.brand("QueueEntryId"))
export type QueueEntryId = typeof QueueEntryId.Type

export class QueueEntry extends Schema.Class<QueueEntry>("QueueEntry")({
  id: QueueEntryId,
  singer: Schema.String,
  song: Song,
  queuedAt: Schema.DateTimeUtc,
  /** How far the song's karaoke track is. Left out when the server doesn't prepare tracks. */
  prep: Schema.optional(PrepStatus)
}) {}

export const Enqueue = Schema.Struct({
  singer: Schema.String,
  songId: SongId
})
export type Enqueue = typeof Enqueue.Type

export class QueueEntryNotFound extends Schema.TaggedError<QueueEntryNotFound>()(
  "QueueEntryNotFound",
  { id: QueueEntryId },
  { httpApiStatus: 404 }
) {}

export class QueueEmpty extends Schema.TaggedError<QueueEmpty>()("QueueEmpty", {}, { httpApiStatus: 409 }) {}
