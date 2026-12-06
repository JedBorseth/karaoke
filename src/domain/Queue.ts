import { Schema } from "effect"
import { Song, SongId } from "./Song.ts"

export const QueueEntryId = Schema.String.pipe(Schema.brand("QueueEntryId"))
export type QueueEntryId = typeof QueueEntryId.Type

export class QueueEntry extends Schema.Class<QueueEntry>("QueueEntry")({
  id: QueueEntryId,
  singer: Schema.String,
  song: Song,
  queuedAt: Schema.DateTimeUtc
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

export class QueueEmpty extends Schema.TaggedError<QueueEmpty>()(
  "QueueEmpty",
  {},
  { httpApiStatus: 409 }
) {}
