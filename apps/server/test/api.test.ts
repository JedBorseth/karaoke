import { assert, layer } from "@effect/vitest"
import { Api, QueueEntryId, SongId } from "@karaoke/api"
import { Effect, Layer, Queue, Stream } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { ApiHandlers } from "../src/http.ts"

// A typed client wired straight to the handlers: same encoding, routing and
// decoding as the real server, without opening a port.
const makeClient = HttpApiTest.groups(Api, ["system", "songs", "queue"])

const TestLayer = Layer.mergeAll(ApiHandlers, HttpServer.layerServices)

layer(TestLayer)("Karaoke API", (it) => {
  it.effect("reports healthy", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      yield* client.health()
    })
  )

  it.effect("creates, fetches and searches songs", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const created = yield* client.songs.create({
        payload: { title: "Africa", artist: "Toto", durationSeconds: 295 }
      })
      const fetched = yield* client.songs.getById({ params: { id: created.id } })
      assert.deepStrictEqual(fetched, created)

      const found = yield* client.songs.list({ query: { search: "toto" } })
      assert.deepStrictEqual(
        found.map((s) => s.id),
        [created.id]
      )
    })
  )

  it.effect("returns SongNotFound for an unknown song", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const error = yield* client.songs.getById({ params: { id: SongId.make("missing") } }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SongNotFound")
    })
  )

  it.effect("queues singers in order and pops them first-in first-out", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const [first, second] = yield* client.songs.list({ query: {} })
      assert.isDefined(first)
      assert.isDefined(second)

      yield* client.queue.enqueue({ payload: { singer: "Jed", songId: first.id } })
      yield* client.queue.enqueue({ payload: { singer: "Josh", songId: second.id } })

      const next = yield* client.queue.next()
      assert.strictEqual(next.singer, "Jed")
      assert.strictEqual(next.song.id, first.id)

      const remaining = yield* client.queue.list()
      assert.deepStrictEqual(
        remaining.map((e) => e.singer),
        ["Josh"]
      )

      const last = remaining[0]
      assert.isDefined(last)
      yield* client.queue.remove({ params: { id: last.id } })
      const error = yield* client.queue.next().pipe(Effect.flip)
      assert.strictEqual(error._tag, "QueueEmpty")
    })
  )

  it.effect("rejects queueing an unknown song and removing an unknown entry", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const enqueueError = yield* client.queue
        .enqueue({ payload: { singer: "Jed", songId: SongId.make("missing") } })
        .pipe(Effect.flip)
      assert.strictEqual(enqueueError._tag, "SongNotFound")

      const removeError = yield* client.queue.remove({ params: { id: QueueEntryId.make("missing") } }).pipe(Effect.flip)
      assert.strictEqual(removeError._tag, "QueueEntryNotFound")
    })
  )

  it.effect("streams the whole queue on connect and after every change", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const [song] = yield* client.songs.list({ query: {} })
      assert.isDefined(song)
      yield* client.queue.enqueue({ payload: { singer: "Jed", songId: song.id } })

      // Read events one at a time, so each change happens after the stream is open.
      const events = yield* client.queue.events()
      const received = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* events.pipe(
        Stream.runForEach((entries) =>
          Queue.offer(
            received,
            entries.map((e) => e.singer)
          )
        ),
        Effect.forkScoped
      )
      const nextEvent = Queue.take(received)

      assert.deepStrictEqual(yield* nextEvent, ["Jed"])
      yield* client.queue.enqueue({ payload: { singer: "Josh", songId: song.id } })
      assert.deepStrictEqual(yield* nextEvent, ["Jed", "Josh"])
      yield* client.queue.next()
      assert.deepStrictEqual(yield* nextEvent, ["Josh"])
      const [josh] = yield* client.queue.list()
      assert.isDefined(josh)
      yield* client.queue.remove({ params: { id: josh.id } })
      assert.deepStrictEqual(yield* nextEvent, [])
    })
  )

  it.effect("doesn't emit for failed changes", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const events = yield* client.queue.events()
      const received = yield* Queue.unbounded<number>()
      yield* events.pipe(
        Stream.runForEach((entries) => Queue.offer(received, entries.length)),
        Effect.forkScoped
      )
      assert.strictEqual(yield* Queue.take(received), 0)

      yield* client.queue.next().pipe(Effect.flip)
      yield* client.queue.remove({ params: { id: QueueEntryId.make("missing") } }).pipe(Effect.flip)
      const [song] = yield* client.songs.list({ query: {} })
      assert.isDefined(song)
      yield* client.queue.enqueue({ payload: { singer: "Jed", songId: song.id } })
      // The next event is the enqueue: the failures sent nothing.
      assert.strictEqual(yield* Queue.take(received), 1)
    })
  )
})
