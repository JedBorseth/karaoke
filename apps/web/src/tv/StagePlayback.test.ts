import { assert, describe, it } from "@effect/vitest"
import { type PlayerReport, QueueEntry } from "@karaoke/api"
import { Context, Effect, Fiber, Layer, PubSub, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import { africa, believin, entry } from "../testing/fixtures.ts"
import {
  type Cue,
  cueDeps,
  cueFromDeps,
  cueOf,
  PlaybackFailed,
  type PlayerEvent,
  playerEventOf,
  StageDirector,
  StagePlayer,
  trackIdOf
} from "./StagePlayback.ts"

const jed = entry("e1", "Jed", africa)
const josh = entry("e2", "Josh", believin)

/** A player that records the commands it gets, with events and failures the test controls. */
class FakePlayer extends Context.Service<
  FakePlayer,
  {
    readonly commands: Array<string>
    /** Songs cued to load during a count-in, apart from the commands that play them. */
    readonly cues: Array<string>
    readonly events: PubSub.PubSub<PlayerEvent>
    position: number
    failNextPlay: boolean
  }
>()("test/FakePlayer") {
  static readonly layer = Layer.effect(
    FakePlayer,
    Effect.map(PubSub.unbounded<PlayerEvent>(), (events) =>
      FakePlayer.of({ commands: [], cues: [], events, position: 0, failNextPlay: false })
    )
  )

  static readonly player = Layer.effect(
    StagePlayer,
    Effect.gen(function* () {
      const fake = yield* FakePlayer
      const record = (command: string) => Effect.sync(() => fake.commands.push(command))
      return StagePlayer.of({
        play: ({ videoId, keyShift, fromSeconds }) =>
          Effect.suspend(() => {
            const key = keyShift === 0 ? "" : ` key ${keyShift}`
            if (!fake.failNextPlay) return record(`play ${videoId} ${fromSeconds}${key}`)
            fake.failNextPlay = false
            return Effect.fail(new PlaybackFailed({ reason: "autoplay blocked" }))
          }),
        cue: ({ videoId, keyShift }, startsAt) =>
          Effect.sync(() => fake.cues.push(`cue ${videoId}${keyShift === 0 ? "" : ` key ${keyShift}`} at ${startsAt}`)),
        pause: record("pause"),
        resume: record("resume"),
        seek: (seconds) => record(`seek ${seconds}`),
        stop: record("stop"),
        position: Effect.sync(() => fake.position),
        events: Stream.fromPubSub(fake.events)
      })
    })
  )
}

const TestLayer = StageDirector.layer.pipe(Layer.provide(FakePlayer.player), Layer.provideMerge(FakePlayer.layer))

const countIn: Cue = {
  entryId: jed.id,
  take: 1,
  videoId: jed.song.videoId,
  keyShift: 0,
  seconds: 0,
  at: 8_000,
  paused: false,
  countIn: true
}

/** Collects the director's reports as they come. */
const collectReports = Effect.gen(function* () {
  const director = yield* StageDirector
  const reports = yield* Queue.unbounded<PlayerReport>()
  yield* director.reports.pipe(
    Stream.runForEach((report) => Queue.offer(reports, report)),
    Effect.forkScoped({ startImmediately: true })
  )
  return reports
})

describe("cues", () => {
  it("turns the stage into a cue and back through Subscription deps", () => {
    const cue = cueOf({ _tag: "CountIn", entry: jed, take: 1, startsAt: 8_000 })
    assert.deepStrictEqual(cue, countIn)
    assert.deepStrictEqual(cueFromDeps(cueDeps(cue)), countIn)
    assert.deepStrictEqual(
      cueOf({ _tag: "Singing", entry: jed, take: 2, position: { seconds: 12, at: 5_000, paused: true } }),
      {
        entryId: jed.id,
        take: 2,
        videoId: jed.song.videoId,
        keyShift: 0,
        seconds: 12,
        at: 5_000,
        paused: true,
        countIn: false
      }
    )
    // The singer's key goes with the cue to the player.
    const lower = new QueueEntry({ ...jed, keyShift: -3 })
    const shiftedCue = cueOf({ _tag: "CountIn", entry: lower, take: 1, startsAt: 8_000 })
    assert.strictEqual(shiftedCue?.keyShift, -3)
    assert.strictEqual(cueFromDeps(cueDeps(shiftedCue))?.keyShift, -3)
    assert.isUndefined(cueOf({ _tag: "Idle" }))
    assert.isUndefined(cueOf({ _tag: "Results", entry: jed, take: 1, until: 0 }))
    assert.isNull(cueDeps(undefined))
    assert.isUndefined(cueFromDeps(null))
  })
})

describe("playerEventOf", () => {
  it("reports the engine's ends and failures only", () => {
    const videoId = jed.song.videoId
    assert.deepStrictEqual(playerEventOf({ _tag: "Ended", trackId: "t", videoId }), { _tag: "Ended", trackId: "t" })
    assert.deepStrictEqual(playerEventOf({ _tag: "Failed", trackId: "t", videoId, reason: "404" }), {
      _tag: "Failed",
      trackId: "t",
      reason: "404"
    })
    assert.isUndefined(playerEventOf({ _tag: "Loading", trackId: "t", videoId }))
    assert.isUndefined(playerEventOf({ _tag: "Idle" }))
  })
})

describe("StageDirector", () => {
  it.effect("starts the song when the count-in ends and reports it", () =>
    Effect.gen(function* () {
      const director = yield* StageDirector
      const fake = yield* FakePlayer
      const reports = yield* collectReports
      const following = yield* Effect.forkChild(director.follow(countIn))
      yield* TestClock.adjust(1)
      // The song loads during the count-in, to start when it ends.
      assert.deepStrictEqual(fake.cues, [`cue ${jed.song.videoId} at 8000`])
      yield* TestClock.adjust(7_998)
      assert.deepStrictEqual(fake.commands, [])
      yield* TestClock.adjust(1)
      yield* Fiber.join(following)
      assert.deepStrictEqual(fake.commands, [`play ${jed.song.videoId} 0`])
      assert.deepStrictEqual(yield* Queue.take(reports), { _tag: "Started", entryId: jed.id, take: 1, seconds: 0 })

      // The same take again (a re-sent state) changes nothing.
      yield* director.follow({ ...countIn, countIn: false, seconds: 0, at: 8_000 })
      assert.deepStrictEqual(fake.commands, [`play ${jed.song.videoId} 0`])
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("plays the song in the singer's key", () =>
    Effect.gen(function* () {
      const director = yield* StageDirector
      const fake = yield* FakePlayer
      const following = yield* Effect.forkChild(director.follow({ ...countIn, keyShift: 2 }))
      yield* TestClock.adjust(8_000)
      yield* Fiber.join(following)
      assert.deepStrictEqual(fake.cues, [`cue ${jed.song.videoId} key 2 at 8000`])
      assert.deepStrictEqual(fake.commands, [`play ${jed.song.videoId} 0 key 2`])
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("pauses and resumes with the host, reporting where it paused, then reports the end", () =>
    Effect.gen(function* () {
      const director = yield* StageDirector
      const fake = yield* FakePlayer
      const reports = yield* collectReports
      yield* director.follow({ ...countIn, at: 0 })
      yield* Queue.take(reports)

      fake.position = 42
      yield* director.follow({ ...countIn, countIn: false, seconds: 42, at: 0, paused: true })
      yield* director.follow({ ...countIn, countIn: false, seconds: 42, at: 0, paused: true })
      assert.deepStrictEqual(yield* Queue.take(reports), { _tag: "Position", entryId: jed.id, take: 1, seconds: 42 })
      yield* director.follow({ ...countIn, countIn: false, seconds: 42, at: 10, paused: false })
      assert.deepStrictEqual(fake.commands.slice(1), ["pause", "resume"])

      // News about an earlier take is ignored.
      yield* PubSub.publish(fake.events, { _tag: "Ended", trackId: trackIdOf(jed.id, 0) })
      yield* PubSub.publish(fake.events, { _tag: "Ended", trackId: trackIdOf(jed.id, 1) })
      assert.deepStrictEqual(yield* Queue.take(reports), { _tag: "Ended", entryId: jed.id, take: 1 })
      // Once it ended, nothing replays it.
      yield* director.follow({ ...countIn, countIn: false, seconds: 42, at: 10, paused: false })
      assert.deepStrictEqual(fake.commands.slice(1), ["pause", "resume"])
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("reports where the song is while it plays", () =>
    Effect.gen(function* () {
      const director = yield* StageDirector
      const fake = yield* FakePlayer
      const reports = yield* collectReports
      yield* director.follow({ ...countIn, at: 0 })
      yield* Queue.take(reports)
      fake.position = 5
      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(yield* Queue.take(reports), { _tag: "Position", entryId: jed.id, take: 1, seconds: 5 })
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("joins a song already under way at its extrapolated position", () =>
    Effect.gen(function* () {
      const director = yield* StageDirector
      const fake = yield* FakePlayer
      const reports = yield* collectReports
      yield* TestClock.adjust(20_000)
      // The server says 10s in at t=15s, so it's 15s in now.
      yield* director.follow({ ...countIn, countIn: false, seconds: 10, at: 15_000 })
      assert.deepStrictEqual(fake.commands, [`play ${jed.song.videoId} 15`])
      assert.strictEqual((yield* Queue.take(reports))._tag, "Position")
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("stops for a new singer or an empty stage, and reports a song that can't play", () =>
    Effect.gen(function* () {
      const director = yield* StageDirector
      const fake = yield* FakePlayer
      const reports = yield* collectReports
      yield* director.follow({ ...countIn, at: 0 })
      yield* Queue.take(reports)

      fake.failNextPlay = true
      yield* director.follow({ ...countIn, entryId: josh.id, videoId: josh.song.videoId, take: 2, at: 0 })
      assert.deepStrictEqual(fake.commands, [`play ${jed.song.videoId} 0`, "stop"])
      assert.deepStrictEqual(yield* Queue.take(reports), {
        _tag: "Failed",
        entryId: josh.id,
        take: 2,
        reason: "autoplay blocked"
      })
      // Not retried while the stage still shows it.
      yield* director.follow({ ...countIn, entryId: josh.id, videoId: josh.song.videoId, take: 2, at: 0 })
      assert.strictEqual(fake.commands.length, 2)

      yield* director.follow(undefined)
      assert.deepStrictEqual(fake.commands, [`play ${jed.song.videoId} 0`, "stop", "stop"])
    }).pipe(Effect.provide(TestLayer))
  )
})
