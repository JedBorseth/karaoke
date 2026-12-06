import { assert, describe, it } from "@effect/vitest"
import { Api, QueueEntryId, type QueueState, type Stage } from "@karaoke/api"
import { Effect, Layer, Option, Stream } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { TestClock } from "effect/testing"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { ApiHandlers } from "../src/http.ts"
import { COUNT_IN_MS, RESULTS_MS } from "../src/session/model.ts"

const makeClient = HttpApiTest.groups(Api, ["queue", "session"])

// A fresh queue and session per test; the TestClock starts at 0.
const TestLayer = ApiHandlers.pipe(Layer.provide(Catalog.layerMemory), Layer.provideMerge(HttpServer.layerServices))

type Client = Effect.Success<typeof makeClient>

/** The first `GET /queue/events` state that matches. */
const nextState = (client: Client, predicate: (state: QueueState) => boolean) =>
  Effect.flatMap(client.queue.events(), (events) =>
    events.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow), Effect.timeout("5 seconds"))
  )

const singerOn = (stage: Stage) => (stage._tag === "Idle" ? undefined : stage.entry.singer)

/** Queues Jed, Josh and Ana, in that order, with the first three seed songs. */
const queueThree = (client: Client) =>
  Effect.forEach(["Jed", "Josh", "Ana"], (singer, index) => {
    const song = SEED_SONGS[index]
    if (song === undefined) return Effect.die("Not enough seed songs")
    return client.queue.enqueue({ payload: { singer, songId: song.videoId } })
  })

describe("Session API", () => {
  it.layer(TestLayer, { buildPerTest: true })((it) => {
    it.effect("counts in the first singer and streams the session alongside the queue", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const idle = yield* client.session.get()
        assert.deepStrictEqual(idle.stage, { _tag: "Idle" })

        yield* TestClock.adjust(1_000)
        const [jed] = yield* queueThree(client)
        assert.isDefined(jed)

        const session = yield* client.session.get()
        assert.deepStrictEqual(session.stage, { _tag: "CountIn", entry: jed, take: 1, startsAt: 1_000 + COUNT_IN_MS })

        const state = yield* nextState(client, () => true)
        assert.deepStrictEqual(
          state.entries.map((entry) => entry.singer),
          ["Jed", "Josh", "Ana"]
        )
        assert.strictEqual(singerOn(state.session.stage), "Jed")
        assert.strictEqual(state.session.revision, session.revision)
        assert.strictEqual(state.serverTime, 1_000)
      })
    )

    it.effect("follows the TV from count-in through singing, pause and resume to results and the next singer", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const [jed] = yield* queueThree(client)
        assert.isDefined(jed)

        yield* TestClock.adjust(COUNT_IN_MS)
        const singing = yield* client.session.report({
          payload: { _tag: "Started", entryId: jed.id, take: 1, seconds: 0 }
        })
        assert.deepStrictEqual(singing.stage, {
          _tag: "Singing",
          entry: jed,
          take: 1,
          position: { seconds: 0, at: COUNT_IN_MS, paused: false }
        })

        yield* TestClock.adjust(30_000)
        const paused = yield* client.session.pause()
        assert.deepStrictEqual(paused.stage._tag === "Singing" && paused.stage.position, {
          seconds: 30,
          at: COUNT_IN_MS + 30_000,
          paused: true
        })
        assert.isAbove(paused.revision, singing.revision)

        yield* TestClock.adjust(5_000)
        const resumed = yield* client.session.resume()
        assert.deepStrictEqual(resumed.stage._tag === "Singing" && resumed.stage.position, {
          seconds: 30,
          at: COUNT_IN_MS + 35_000,
          paused: false
        })

        // A report about another take changes nothing.
        const stale = yield* client.session.report({ payload: { _tag: "Ended", entryId: jed.id, take: 7 } })
        assert.strictEqual(stale.stage._tag, "Singing")
        assert.strictEqual(stale.revision, resumed.revision)

        const results = yield* client.session.report({ payload: { _tag: "Ended", entryId: jed.id, take: 1 } })
        assert.strictEqual(results.stage._tag, "Results")

        // When the results are over, Jed leaves the queue and Josh is counted in.
        yield* TestClock.adjust(RESULTS_MS)
        const next = yield* nextState(client, (state) => singerOn(state.session.stage) === "Josh")
        assert.strictEqual(next.session.stage._tag, "CountIn")
        assert.deepStrictEqual(
          next.entries.map((entry) => entry.singer),
          ["Josh", "Ana"]
        )
      })
    )

    it.effect("skips and restarts the singer on stage, and rejects controls that don't apply", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        assert.strictEqual((yield* client.session.skip().pipe(Effect.flip))._tag, "NothingOnStage")
        assert.strictEqual((yield* client.session.restart().pipe(Effect.flip))._tag, "NothingOnStage")

        yield* queueThree(client)
        assert.strictEqual((yield* client.session.pause().pipe(Effect.flip))._tag, "NotSinging")
        assert.strictEqual((yield* client.session.resume().pipe(Effect.flip))._tag, "NotSinging")

        const skipped = yield* client.session.skip()
        assert.strictEqual(singerOn(skipped.stage), "Josh")
        assert.deepStrictEqual(
          (yield* client.queue.list()).map((entry) => entry.singer),
          ["Josh", "Ana"]
        )

        yield* TestClock.adjust(2_000)
        const restarted = yield* client.session.restart()
        assert.deepStrictEqual(
          restarted.stage._tag === "CountIn" && [
            restarted.stage.entry.singer,
            restarted.stage.take,
            restarted.stage.startsAt
          ],
          ["Josh", 3, 2_000 + COUNT_IN_MS]
        )
      })
    )

    it.effect("calls the next singer when a host removes the one on stage", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const [jed] = yield* queueThree(client)
        assert.isDefined(jed)
        yield* client.queue.remove({ params: { id: jed.id } })
        const session = yield* client.session.get()
        assert.strictEqual(singerOn(session.stage), "Josh")
      })
    )

    it.effect("reorders the queue", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const [jed, josh, ana] = yield* queueThree(client)
        assert.isDefined(jed)
        assert.isDefined(josh)
        assert.isDefined(ana)
        const singers = Effect.map(client.queue.list(), (entries) => entries.map((entry) => entry.singer))

        yield* client.queue.move({ params: { id: ana.id }, payload: { before: josh.id } })
        assert.deepStrictEqual(yield* singers, ["Jed", "Ana", "Josh"])

        yield* client.queue.move({ params: { id: ana.id }, payload: { before: null } })
        assert.deepStrictEqual(yield* singers, ["Jed", "Josh", "Ana"])

        // Before itself, or where it already is: nothing changes.
        yield* client.queue.move({ params: { id: josh.id }, payload: { before: josh.id } })
        yield* client.queue.move({ params: { id: josh.id }, payload: { before: ana.id } })
        assert.deepStrictEqual(yield* singers, ["Jed", "Josh", "Ana"])

        // Moving someone ahead of the singer on stage doesn't take the stage from them.
        yield* client.queue.move({ params: { id: ana.id }, payload: { before: jed.id } })
        assert.deepStrictEqual(yield* singers, ["Ana", "Jed", "Josh"])
        assert.strictEqual(singerOn((yield* client.session.get()).stage), "Jed")

        const missing = QueueEntryId.make("missing")
        const unknownEntry = yield* client.queue
          .move({ params: { id: missing }, payload: { before: null } })
          .pipe(Effect.flip)
        assert.deepStrictEqual(unknownEntry._tag === "QueueEntryNotFound" && unknownEntry.id, missing)
        const unknownBefore = yield* client.queue
          .move({ params: { id: jed.id }, payload: { before: missing } })
          .pipe(Effect.flip)
        assert.deepStrictEqual(unknownBefore._tag === "QueueEntryNotFound" && unknownBefore.id, missing)
      })
    )
  })
})
