import type { SongNotFound } from "@karaoke/api"
import { type Enqueue, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound } from "@karaoke/api"
import { Context, DateTime, Effect, Layer, PubSub, Stream } from "effect"
import { Songs } from "./Songs.ts"

export class Queue extends Context.Service<
  Queue,
  {
    list: Effect.Effect<ReadonlyArray<QueueEntry>>
    enqueue(input: Enqueue): Effect.Effect<QueueEntry, SongNotFound>
    /** Pop the next singer off the front of the queue. */
    next: Effect.Effect<QueueEntry, QueueEmpty>
    remove(id: QueueEntryId): Effect.Effect<void, QueueEntryNotFound>
    /** The whole queue after every change. Subscribers get changes made after they subscribe. */
    changes: Stream.Stream<ReadonlyArray<QueueEntry>>
  }
>()("karaoke/Queue") {
  /** In-memory, single-room queue. */
  static readonly layerMemory = Layer.effect(
    Queue,
    Effect.gen(function* () {
      const songs = yield* Songs
      let entries: Array<QueueEntry> = []
      const changed = yield* PubSub.sliding<ReadonlyArray<QueueEntry>>(1)
      const publish = Effect.suspend(() => PubSub.publish(changed, entries))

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
          yield* publish
          return entry
        }),
        next: Effect.suspend(() => {
          const [head, ...rest] = entries
          if (head === undefined) return Effect.fail(new QueueEmpty())
          entries = rest
          return Effect.as(publish, head)
        }),
        remove: Effect.fn("Queue.remove")(function* (id) {
          if (!entries.some((e) => e.id === id)) return yield* new QueueEntryNotFound({ id })
          entries = entries.filter((e) => e.id !== id)
          yield* publish
        }),
        changes: Stream.fromPubSub(changed)
      })
    })
  )
}
