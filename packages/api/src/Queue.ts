import { Effect, Schema } from "effect"
import { KeyShift, PrepStatus } from "./Karaoke.ts"
import { Song, SongId } from "./Song.ts"

export const QueueEntryId = Schema.String.pipe(Schema.brand("QueueEntryId"))
export type QueueEntryId = typeof QueueEntryId.Type

export class QueueEntry extends Schema.Class<QueueEntry>("QueueEntry")({
  id: QueueEntryId,
  singer: Schema.String,
  song: Song,
  queuedAt: Schema.DateTimeUtc,
  /**
   * The key the singer wants, in semitones from the song's own (-6 to +6; 0
   * is the original key). The TV plays the backing track moved by this much,
   * and the melody chart and scoring must be moved by the same amount
   * (`GET /karaoke/:videoId/chart?keyShift=<keyShift>`). Always sent; 0 when
   * left out of an older payload.
   */
  keyShift: KeyShift.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
    Schema.withConstructorDefault(Effect.succeed(0))
  ),
  /** How far the song's karaoke track is. Left out when the server doesn't prepare tracks. */
  prep: Schema.optional(PrepStatus)
}) {}

export const Enqueue = Schema.Struct({
  singer: Schema.String,
  songId: SongId,
  /** The key to sing it in, in semitones from the song's own. Defaults to 0. */
  keyShift: Schema.optionalKey(KeyShift)
})
export type Enqueue = typeof Enqueue.Type

/** Move a queued entry's song to another key. */
export const SetKey = Schema.Struct({
  keyShift: KeyShift
})
export type SetKey = typeof SetKey.Type

/** The entry is on stage: its key can't change mid-song. */
export class EntryOnStage extends Schema.TaggedError<EntryOnStage>()(
  "EntryOnStage",
  { id: QueueEntryId },
  { httpApiStatus: 409 }
) {}

export class QueueEntryNotFound extends Schema.TaggedError<QueueEntryNotFound>()(
  "QueueEntryNotFound",
  { id: QueueEntryId },
  { httpApiStatus: 404 }
) {}

export class QueueEmpty extends Schema.TaggedError<QueueEmpty>()("QueueEmpty", {}, { httpApiStatus: 409 }) {}
