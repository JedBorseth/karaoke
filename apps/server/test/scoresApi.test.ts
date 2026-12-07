import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Api, type HighScores, type PartScore, QueueEntry, QueueEntryId, scoreWord, TakeScores } from "@karaoke/api"
import { wordFor } from "@karaoke/dsp"
import { DateTime, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { TestClock } from "effect/testing"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { DATABASE_FILE, Database } from "../src/db/Database.ts"
import { ApiHandlers } from "../src/http.ts"
import { ScoreBook } from "../src/scores/ScoreBook.ts"
import { COUNT_IN_MS, RESULTS_MS } from "../src/session/model.ts"

const makeClient = HttpApiTest.groups(Api, ["queue", "session", "scores"])

// A fresh queue, session and score book per test; the TestClock starts at 0.
const TestLayer = ApiHandlers.pipe(Layer.provide(Catalog.layerMemory), Layer.provideMerge(HttpServer.layerServices))

type Client = Effect.Success<typeof makeClient>

const [first, second] = SEED_SONGS
if (first === undefined || second === undefined) throw new Error("Not enough seed songs")

const part = (mic: 1 | 2, score: number, perfectLines = 3, lines = 10): PartScore => ({
  mic,
  score,
  perfectLines,
  lines
})

/** Plays the entry's song on stage to its end: the stage is then its `Results`. */
const singThrough = (client: Client, entry: QueueEntry) =>
  Effect.gen(function* () {
    const counting = yield* client.session.get()
    if (counting.stage._tag !== "CountIn" || counting.stage.entry.id !== entry.id) {
      return yield* Effect.die(`Expected ${entry.singer} to be counted in, got ${counting.stage._tag}`)
    }
    const take = counting.stage.take
    yield* TestClock.adjust(COUNT_IN_MS)
    yield* client.session.report({ payload: { _tag: "Started", entryId: entry.id, take, seconds: 0 } })
    yield* TestClock.adjust(60_000)
    const results = yield* client.session.report({ payload: { _tag: "Ended", entryId: entry.id, take } })
    assert.strictEqual(results.stage._tag, "Results")
    return take
  })

/** The first `GET /scores/events` state that matches. */
const nextScores = (client: Client, predicate: (scores: HighScores) => boolean) =>
  Effect.flatMap(client.scores.events(), (events) =>
    events.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow), Effect.timeout("5 seconds"))
  )

describe("Scores API", () => {
  it.layer(TestLayer, { buildPerTest: true })((it) => {
    it.effect("keeps a take once its results show, with the singer and song from the stage", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const jed = yield* client.queue.enqueue({ payload: { singer: "Jed", songId: first.videoId } })
        const take = yield* singThrough(client, jed)

        const recorded = yield* client.scores.record({
          payload: { entryId: jed.id, take, parts: [part(1, 7_120), part(2, 8_450, 5, 10)] }
        })
        assert.strictEqual(recorded.take.singer, "Jed")
        assert.deepStrictEqual(recorded.take.song, first)
        // A take's score is its best part's.
        assert.strictEqual(recorded.take.score, 8_450)
        assert.strictEqual(recorded.take.word, "Rock star")
        assert.deepStrictEqual(recorded.take.parts, [part(1, 7_120), part(2, 8_450, 5, 10)])
        assert.isNull(recorded.previousBest)
        assert.deepStrictEqual(
          recorded.songTop.map((kept) => kept.score),
          [8_450]
        )

        // Sending it again, even once the stage has moved on, answers what was kept.
        yield* TestClock.adjust(RESULTS_MS)
        assert.strictEqual((yield* client.session.get()).stage._tag, "Idle")
        const again = yield* client.scores.record({ payload: { entryId: jed.id, take, parts: [part(1, 10_000)] } })
        assert.deepStrictEqual(again, recorded)
        const scores = yield* client.scores.list({ query: {} })
        assert.strictEqual(scores.top.length, 1)
      })
    )

    it.effect("refuses a take whose results aren't showing", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const jed = yield* client.queue.enqueue({ payload: { singer: "Jed", songId: first.videoId } })

        // Counting in: the song hasn't been sung.
        const early = yield* client.scores
          .record({ payload: { entryId: jed.id, take: 1, parts: [part(1, 5_000)] } })
          .pipe(Effect.flip)
        assert.deepStrictEqual(early._tag === "TakeNotFinished" && [early.entryId, early.take], [jed.id, 1])

        const take = yield* singThrough(client, jed)
        // An earlier take of the same entry.
        const stale = yield* client.scores
          .record({ payload: { entryId: jed.id, take: take + 1, parts: [part(1, 5_000)] } })
          .pipe(Effect.flip)
        assert.strictEqual(stale._tag, "TakeNotFinished")
        assert.deepStrictEqual((yield* client.scores.list({ query: {} })).top, [])
      })
    )

    it.effect("tells a singer their best before, by name whatever its case, and lists the high scores", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const scoreTake = (singer: string, songId: typeof first.videoId, score: number) =>
          Effect.gen(function* () {
            const entry = yield* client.queue.enqueue({ payload: { singer, songId } })
            const take = yield* singThrough(client, entry)
            const recorded = yield* client.scores.record({
              payload: { entryId: entry.id, take, parts: [part(1, score)] }
            })
            yield* TestClock.adjust(RESULTS_MS)
            return recorded
          })

        const firstTry = yield* scoreTake("Ana", first.videoId, 6_000)
        assert.isNull(firstTry.previousBest)
        yield* scoreTake("Josh", first.videoId, 9_200)
        yield* scoreTake("Jed", second.videoId, 4_000)
        const secondTry = yield* scoreTake(" ana ", first.videoId, 7_300)
        assert.strictEqual(secondTry.previousBest, 6_000)
        assert.deepStrictEqual(
          secondTry.songTop.map((kept) => [kept.singer, kept.score]),
          [
            ["Josh", 9_200],
            [" ana ", 7_300],
            ["Ana", 6_000]
          ]
        )

        const all = yield* client.scores.list({ query: {} })
        assert.deepStrictEqual(
          all.top.map((kept) => kept.score),
          [9_200, 7_300, 6_000, 4_000]
        )
        assert.deepStrictEqual(
          all.recent.map((kept) => kept.score),
          [7_300, 4_000, 9_200, 6_000]
        )
        const oneSong = yield* client.scores.list({ query: { videoId: second.videoId } })
        assert.deepStrictEqual(
          oneSong.top.map((kept) => [kept.singer, kept.word]),
          [["Jed", "Getting there"]]
        )
      })
    )

    it.effect("streams the high scores, again after each take kept", () =>
      Effect.gen(function* () {
        const client = yield* makeClient
        const empty = yield* nextScores(client, () => true)
        assert.deepStrictEqual(empty.top, [])

        const jed = yield* client.queue.enqueue({ payload: { singer: "Jed", songId: first.videoId } })
        const take = yield* singThrough(client, jed)
        const events = yield* client.scores.events()
        // Already open before the take is kept.
        const updated = yield* events.pipe(
          Stream.filter((scores) => scores.top.length > 0),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true })
        )
        yield* client.scores.record({ payload: { entryId: jed.id, take, parts: [part(1, 9_500)] } })
        const scores = Option.getOrThrow(yield* Fiber.join(updated))
        assert.deepStrictEqual(
          scores.top.map((kept) => [kept.singer, kept.score, kept.word]),
          [["Jed", 9_500, "Superstar"]]
        )
      })
    )
  })

  it("accepts each mic once, with scores out of 10 000", () => {
    const decode = Schema.decodeUnknownExit(TakeScores)
    const take = { entryId: "e1", take: 1 }
    assert.isTrue(Exit.isSuccess(decode({ ...take, parts: [part(1, 10_000), part(2, 0)] })))
    assert.isTrue(Exit.isFailure(decode({ ...take, parts: [part(1, 5_000), part(1, 6_000)] })))
    assert.isTrue(Exit.isFailure(decode({ ...take, parts: [] })))
    assert.isTrue(Exit.isFailure(decode({ ...take, parts: [part(1, 10_001)] })))
    assert.isTrue(Exit.isFailure(decode({ ...take, parts: [{ ...part(1, 5_000), mic: 3 }] })))
  })

  it("words a score as the TV's scorer does", () => {
    for (let score = 0; score <= 10_000; score += 50) assert.strictEqual(scoreWord(score), wordFor(score))
  })
})

describe("ScoreBook in SQLite", () => {
  it.effect("keeps takes across a restart", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-scores-"))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
      )
      const open = () => ScoreBook.layer.pipe(Layer.provide(Database.layerFile(join(dir, DATABASE_FILE))))
      const entry = new QueueEntry({
        id: QueueEntryId.make("e1"),
        singer: "Jed",
        song: first,
        queuedAt: DateTime.makeUnsafe("2026-12-06T20:00:00Z")
      })

      const kept = yield* ScoreBook.use((book) => book.record(entry, 2, [part(1, 6_400)])).pipe(Effect.provide(open()))
      const reopened = yield* Effect.gen(function* () {
        const book = yield* ScoreBook
        return { recorded: yield* book.recorded(entry.id, 2), scores: yield* book.highScores() }
      }).pipe(Effect.provide(open()))
      assert.deepStrictEqual(reopened.recorded, Option.some(kept))
      assert.deepStrictEqual(
        reopened.scores.top.map((take) => [take.singer, take.take, take.score]),
        [["Jed", 2, 6_400]]
      )
    })
  )
})
