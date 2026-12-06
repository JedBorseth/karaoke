import { Context, DateTime, Effect, Layer } from "effect"
import { type Enqueue, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound } from "../domain/Queue.ts"
import type { SongNotFound } from "../domain/Song.ts"
import { Songs } from "./Songs.ts"

export class Queue extends Context.Service<
  Queue,
  {
    list: Effect.Effect<ReadonlyArray<QueueEntry>>
    enqueue(input: Enqueue): Effect.Effect<QueueEntry, SongNotFound>
    /** Pop the next singer off the front of the queue. */
    next: Effect.Effect<QueueEntry, QueueEmpty>
    remove(id: QueueEntryId): Effect.Effect<void, QueueEntryNotFound>
  }
>()("karaoke/Queue") {
  /** In-memory, single-room queue. */
  static readonly layerMemory = Layer.effect(
    Queue,
    Effect.gen(function* () {
      const songs = yield* Songs
      let entries: Array<QueueEntry> = []

      return Queue.of({
        list: Effect.sync(() => entries),
        enqueue: Effect.fn("Queue.enqueue")(function* (input) {
          const song = yield* songs.getById(input.songId)
          const entry = new QueueEntry({
            id: QueueEntryId.make(crypto.randomUUID()),
            singer: input.singer,
            song,
            queuedAt: yield* DateTime.now
          })
          entries = [...entries, entry]
          return entry
        }),
        next: Effect.suspend(() => {
          const [head, ...rest] = entries
          if (head === undefined) return Effect.fail(new QueueEmpty())
          entries = rest
          return Effect.succeed(head)
        }),
        remove: Effect.fn("Queue.remove")(function* (id) {
          if (!entries.some((e) => e.id === id)) return yield* new QueueEntryNotFound({ id })
          entries = entries.filter((e) => e.id !== id)
        })
      })
    })
  )
}
