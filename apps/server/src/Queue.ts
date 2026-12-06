import type { CatalogUnavailable, SongNotFound } from "@karaoke/api"
import { type Enqueue, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound } from "@karaoke/api"
import { Context, DateTime, Effect, Layer, Stream, SubscriptionRef } from "effect"
import { Catalog } from "./catalog/index.ts"

export class Queue extends Context.Service<
  Queue,
  {
    list: Effect.Effect<ReadonlyArray<QueueEntry>>
    /** The whole queue after every change. Subscribers get changes made after they subscribe. */
    changes: Stream.Stream<ReadonlyArray<QueueEntry>>
    /** The current queue, then the whole queue again after every change. */
    watch: Stream.Stream<ReadonlyArray<QueueEntry>>
    enqueue(input: Enqueue): Effect.Effect<QueueEntry, SongNotFound | CatalogUnavailable>
    /** Pop the next singer off the front of the queue. */
    next: Effect.Effect<QueueEntry, QueueEmpty>
    remove(id: QueueEntryId): Effect.Effect<void, QueueEntryNotFound>
  }
>()("karaoke/Queue") {
  /** In-memory, single-room queue. */
  static readonly layerMemory = Layer.effect(
    Queue,
    Effect.gen(function* () {
      const catalog = yield* Catalog
      const entries = yield* SubscriptionRef.make<ReadonlyArray<QueueEntry>>([])

      return Queue.of({
        list: SubscriptionRef.get(entries),
        // `SubscriptionRef.changes` reads the current value and subscribes in
        // one step, so no change slips between the two.
        changes: SubscriptionRef.changes(entries).pipe(Stream.drop(1)),
        watch: SubscriptionRef.changes(entries),
        enqueue: Effect.fn("Queue.enqueue")(function* (input) {
          const song = yield* catalog.getById(input.songId)
          const entry = new QueueEntry({
            id: QueueEntryId.make(crypto.randomUUID()),
            singer: input.singer,
            song,
            queuedAt: yield* DateTime.now
          })
          yield* SubscriptionRef.update(entries, (current) => [...current, entry])
          return entry
        }),
        next: SubscriptionRef.modifyEffect(entries, ([head, ...rest]) =>
          head === undefined ? Effect.fail(new QueueEmpty()) : Effect.succeed([head, rest] as const)
        ),
        remove: (id) =>
          SubscriptionRef.modifyEffect(entries, (current) =>
            current.some((e) => e.id === id)
              ? Effect.succeed([undefined, current.filter((e) => e.id !== id)] as const)
              : Effect.fail(new QueueEntryNotFound({ id }))
          )
      })
    })
  )
}
