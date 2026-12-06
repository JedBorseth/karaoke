import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { Api } from "../src/api/Api.ts"
import { QueueEntryId } from "../src/domain/Queue.ts"
import { SongId } from "../src/domain/Song.ts"
import { ApiHandlers } from "../src/server/http.ts"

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
})
