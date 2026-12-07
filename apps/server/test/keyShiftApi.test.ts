import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import { Api, KeyChangeUnavailable, KeyShiftParam, QueueEntry, QueueEntryId, SongId } from "@karaoke/api"
import { Duration, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect"
import { HttpApiTest } from "effect/http-api"
import { afterAll } from "vitest"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { QueueHandlers } from "../src/http.ts"
import { KeyShifts } from "../src/karaoke/keyService.ts"
import { KaraokeHandlers } from "../src/karaoke/routes.ts"
import { KaraokePrep } from "../src/karaoke/service.ts"
import { Party } from "../src/party/Party.ts"
import { Queue } from "../src/Queue.ts"
import { Session } from "../src/session/Session.ts"
import { MusicVideos } from "../src/video/service.ts"

const [first, second] = SEED_SONGS
if (first === undefined || second === undefined) throw new Error("Not enough seed songs")
const RENDERED = first.videoId

// A render on disk: Bohemian Rhapsody, two semitones up, from its instrumental.
const directory = mkdtempSync(join(tmpdir(), "karaoke-keys-test-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
const shifted = Uint8Array.from({ length: 64 }, (_, index) => index * 3)
writeFileSync(join(directory, "2.instrumental.m4a"), shifted)

/** Whether the fake render is done: until then every entry with a key reads `ChangingKey`. */
const rendered = Effect.runSync(SubscriptionRef.make(true))

/** Key changes as a test drives them. `available: false` is a server without rubberband. */
const fakeKeys = (available: boolean) =>
  Layer.succeed(KeyShifts)(
    KeyShifts.of({
      check: available ? Effect.void : Effect.fail(new KeyChangeUnavailable({ message: "no rubberband" })),
      annotate: (entries) =>
        Effect.map(SubscriptionRef.get(rendered), (done) =>
          entries.map((entry) =>
            done || entry.keyShift === 0
              ? entry
              : new QueueEntry({ ...entry, prep: { _tag: "ChangingKey", progress: 0.5 } })
          )
        ),
      changes: SubscriptionRef.changes(rendered).pipe(Stream.drop(1), Stream.as(undefined)),
      file: (videoId, keyShift, source) =>
        Effect.succeed(
          videoId === RENDERED && keyShift === 2 && source === "instrumental"
            ? Option.some({ path: join(directory, "2.instrumental.m4a"), size: shifted.length })
            : Option.none()
        )
    })
  )

const makeClient = HttpApiTest.groups(Api, ["karaoke", "queue"])

const testLayer = (available: boolean) =>
  Layer.mergeAll(QueueHandlers, KaraokeHandlers).pipe(
    Layer.provide(Session.layer),
    Layer.provide(Queue.layerMemory),
    Layer.provide(Party.layerOff),
    Layer.provide(Catalog.makeMemoryLayer(SEED_SONGS)),
    Layer.provide(KaraokePrep.layerNone),
    Layer.provide(fakeKeys(available)),
    Layer.provide(MusicVideos.layerNone),
    Layer.provideMerge(NodeHttpServer.layerHttpServices)
  )

describe("key shift in paths", () => {
  const decode = Schema.decodeUnknownOption(KeyShiftParam)
  it("takes -6 to 6 semitones, signed or not, but not 0", () => {
    assert.deepStrictEqual(decode("2"), Option.some(2))
    assert.deepStrictEqual(decode("+2"), Option.some(2))
    assert.deepStrictEqual(decode("-6"), Option.some(-6))
    for (const bad of ["0", "7", "-7", "1.5", "up", ""]) assert.isTrue(Option.isNone(decode(bad)), bad)
  })
})

layer(testLayer(true))("queue entries with a key", (it) => {
  it.effect("queues a song in another key and changes it while it waits, not while it's on stage", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const jed = yield* client.queue.enqueue({ payload: { singer: "Jed", songId: first.videoId } })
      assert.strictEqual(jed.keyShift, 0)
      const ana = yield* client.queue.enqueue({ payload: { singer: "Ana", songId: second.videoId, keyShift: -3 } })
      assert.strictEqual(ana.keyShift, -3)

      const changed = yield* client.queue.setKey({ params: { id: ana.id }, payload: { keyShift: 4 } })
      assert.strictEqual(changed.keyShift, 4)
      assert.deepStrictEqual(
        (yield* client.queue.list()).map((entry) => [entry.singer, entry.keyShift]),
        [
          ["Jed", 0],
          ["Ana", 4]
        ]
      )

      // Jed is counted in already: his key stays put.
      const state = yield* Effect.flatMap(client.queue.events(), Stream.runHead)
      assert.strictEqual(Option.map(state, (s) => s.session.stage._tag).pipe(Option.getOrUndefined), "CountIn")
      const locked = yield* Effect.flip(client.queue.setKey({ params: { id: jed.id }, payload: { keyShift: 1 } }))
      assert.strictEqual(locked._tag, "EntryOnStage")

      const missing = yield* Effect.flip(
        client.queue.setKey({ params: { id: QueueEntryId.make("nope") }, payload: { keyShift: 1 } })
      )
      assert.strictEqual(missing._tag, "QueueEntryNotFound")
    })
  )

  it.effect("holds a singer's turn until their key is rendered", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      // Clear the stage from the test before.
      for (const entry of yield* client.queue.list()) yield* client.queue.remove({ params: { id: entry.id } })
      yield* SubscriptionRef.set(rendered, false)
      yield* client.queue.enqueue({ payload: { singer: "Steve", songId: second.videoId, keyShift: 2 } })
      const events = yield* client.queue.events()
      const seen = yield* events.pipe(
        Stream.map((state) => [state.session.stage._tag, state.entries[0]?.prep?._tag] as const),
        Stream.tap(([stage]) => (stage === "Idle" ? SubscriptionRef.set(rendered, true) : Effect.void)),
        Stream.takeUntil(([stage]) => stage === "CountIn"),
        Stream.runCollect,
        Effect.timeout(Duration.seconds(5))
      )
      assert.deepStrictEqual(seen[0], ["Idle", "ChangingKey"])
      assert.strictEqual(seen[seen.length - 1]?.[0], "CountIn")
    })
  )
})

layer(testLayer(true))("GET /karaoke/:videoId/keys/:keyShift/{instrumental,original}.m4a", (it) => {
  it.effect("serves a rendered key whole and in byte ranges", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const [body, response] = yield* client.karaoke.shiftedInstrumental({
        params: { videoId: RENDERED, keyShift: 2 },
        headers: {},
        responseMode: "decoded-and-response"
      })
      const bytes = yield* Stream.runCollect(body)
      assert.deepStrictEqual(
        bytes.flatMap((chunk) => [...chunk]),
        [...shifted]
      )
      assert.strictEqual(response.headers["content-type"], "audio/mp4")

      const partial = yield* client.karaoke.shiftedInstrumental({
        params: { videoId: RENDERED, keyShift: 2 },
        headers: { range: "bytes=4-7" },
        responseMode: "response-only"
      })
      assert.strictEqual(partial.status, 206)
      assert.strictEqual(partial.headers["content-range"], "bytes 4-7/64")
      assert.deepStrictEqual([...new Uint8Array(yield* partial.arrayBuffer)], [...shifted.slice(4, 8)])
    })
  )

  it.effect("answers ShiftedTrackNotReady (404) for a key or source not rendered", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const otherKey = yield* Effect.flip(
        client.karaoke.shiftedInstrumental({ params: { videoId: RENDERED, keyShift: -2 }, headers: {} })
      )
      assert.strictEqual(otherKey._tag, "ShiftedTrackNotReady")
      if (otherKey._tag === "ShiftedTrackNotReady") assert.strictEqual(otherKey.keyShift, -2)
      const original = yield* client.karaoke.shiftedOriginal({
        params: { videoId: SongId.make(second.videoId), keyShift: 2 },
        headers: {},
        responseMode: "response-only"
      })
      assert.strictEqual(original.status, 404)
    })
  )
})

layer(testLayer(false))("a server that can't change keys", (it) => {
  it.effect("says so (409) when asked for another key, and queues songs in their own key", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const refused = yield* Effect.flip(
        client.queue.enqueue({ payload: { singer: "Ana", songId: first.videoId, keyShift: 2 } })
      )
      assert.strictEqual(refused._tag, "KeyChangeUnavailable")
      const ana = yield* client.queue.enqueue({ payload: { singer: "Ana", songId: first.videoId } })
      const ben = yield* client.queue.enqueue({ payload: { singer: "Ben", songId: second.videoId, keyShift: 0 } })
      assert.strictEqual(ana.keyShift, 0)
      const unchanged = yield* Effect.flip(client.queue.setKey({ params: { id: ben.id }, payload: { keyShift: -1 } }))
      assert.strictEqual(unchanged._tag, "KeyChangeUnavailable")
      // Back to the original key is always fine.
      assert.strictEqual((yield* client.queue.setKey({ params: { id: ben.id }, payload: { keyShift: 0 } })).keyShift, 0)
    })
  )
})
