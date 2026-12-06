import { assert, describe, it } from "@effect/vitest"
import { type PlayerReport, positionAt, QueueEntry, QueueEntryId, Song, SongId, type Stage } from "@karaoke/api"
import { DateTime, Option } from "effect"
import {
  COUNT_IN_MS,
  type Context,
  DRIFT_TOLERANCE_SECONDS,
  deadlineOf,
  type Event,
  initialModel,
  type Model,
  type Outcome,
  RESULTS_MS,
  update
} from "../src/session/model.ts"

const entry = (id: string, singer: string) =>
  new QueueEntry({
    id: QueueEntryId.make(id),
    singer,
    song: new Song({ videoId: SongId.make(`video-${id}`), title: `Song ${id}`, artists: [{ name: "Band" }] }),
    queuedAt: DateTime.makeUnsafe("2026-12-06T20:00:00Z")
  })

const jed = entry("e1", "Jed")
const josh = entry("e2", "Josh")
const ana = entry("e3", "Ana")

const context = (now: number, queue: ReadonlyArray<QueueEntry>, isReady = (_: QueueEntry) => true): Context => ({
  now,
  queue,
  isReady
})

const applied = (outcome: Outcome) => {
  if (outcome._tag !== "Applied") throw new Error(`Expected the event to apply, but it was rejected: ${outcome.reason}`)
  return outcome
}

/** Apply events in order against one queue, returning the final model. */
const run = (model: Model, steps: ReadonlyArray<readonly [Event, Context]>): Model =>
  steps.reduce((current, [event, ctx]) => applied(update(current, event, ctx)).model, model)

const report = (stage: Stage, make: (entryId: QueueEntryId, take: number) => PlayerReport): Event => {
  if (stage._tag === "Idle") throw new Error("Nobody is on stage")
  return { _tag: "Report", report: make(stage.entry.id, stage.take) }
}

const started = (stage: Stage, seconds = 0) =>
  report(stage, (entryId, take) => ({ _tag: "Started", entryId, take, seconds }))
const position = (stage: Stage, seconds: number) =>
  report(stage, (entryId, take) => ({ _tag: "Position", entryId, take, seconds }))
const ended = (stage: Stage) => report(stage, (entryId, take) => ({ _tag: "Ended", entryId, take }))

/** Jed counted in at t=0 with Josh next. */
const countedIn = run(initialModel, [[{ _tag: "QueueChanged" }, context(0, [jed, josh])]])
/** Jed singing from t=8s. */
const singing = run(countedIn, [[started(countedIn.stage), context(COUNT_IN_MS, [jed, josh])]])

describe("session model", () => {
  describe("calling singers", () => {
    it("stays idle with an empty queue", () => {
      const outcome = applied(update(initialModel, { _tag: "QueueChanged" }, context(0, [])))
      assert.deepStrictEqual(outcome.model, initialModel)
      assert.isFalse(outcome.broadcast)
    })

    it("counts the first singer in when someone queues", () => {
      const outcome = applied(update(initialModel, { _tag: "QueueChanged" }, context(1_000, [jed, josh])))
      assert.isTrue(outcome.broadcast)
      assert.isTrue(Option.isNone(outcome.finished))
      assert.deepStrictEqual(outcome.model.stage, {
        _tag: "CountIn",
        entry: jed,
        take: 1,
        startsAt: 1_000 + COUNT_IN_MS
      })
      assert.strictEqual(outcome.model.revision, 1)
    })

    it("waits for the first singer's song to be ready, without letting others jump ahead", () => {
      const notReady = (queued: QueueEntry) => queued.id !== jed.id
      const waiting = applied(update(initialModel, { _tag: "QueueChanged" }, context(0, [jed, josh], notReady)))
      assert.strictEqual(waiting.model.stage._tag, "Idle")
      assert.isFalse(waiting.broadcast)

      const ready = applied(update(waiting.model, { _tag: "QueueChanged" }, context(5_000, [jed, josh])))
      assert.strictEqual(ready.model.stage._tag, "CountIn")
      assert.strictEqual(ready.model.stage._tag === "CountIn" && ready.model.stage.entry.id, jed.id)
    })

    it("keeps the singer on stage when others queue or move ahead of them", () => {
      const outcome = applied(update(countedIn, { _tag: "QueueChanged" }, context(2_000, [josh, ana, jed])))
      assert.deepStrictEqual(outcome.model, countedIn)
      assert.isFalse(outcome.broadcast)
    })
  })

  describe("count-in and singing", () => {
    it("starts singing when the TV reports the song started", () => {
      const outcome = applied(update(countedIn, started(countedIn.stage, 0.25), context(8_100, [jed, josh])))
      assert.deepStrictEqual(outcome.model.stage, {
        _tag: "Singing",
        entry: jed,
        take: 1,
        position: { seconds: 0.25, at: 8_100, paused: false }
      })
      assert.isTrue(outcome.broadcast)
    })

    it("extrapolates the position from its anchor while playing, not while paused", () => {
      assert.strictEqual(positionAt({ seconds: 10, at: 1_000, paused: false }, 3_500), 12.5)
      assert.strictEqual(positionAt({ seconds: 10, at: 1_000, paused: true }, 3_500), 10)
      // A client clock behind the anchor doesn't move it backwards.
      assert.strictEqual(positionAt({ seconds: 10, at: 1_000, paused: false }, 500), 10)
    })

    it("re-anchors quietly on small drift and tells everyone on large drift", () => {
      const small = applied(update(singing, position(singing.stage, 10.1), context(18_000, [jed, josh])))
      assert.isFalse(small.broadcast)
      assert.strictEqual(small.model.revision, singing.revision)
      assert.deepStrictEqual(small.model.stage._tag === "Singing" && small.model.stage.position, {
        seconds: 10.1,
        at: 18_000,
        paused: false
      })

      const large = applied(
        update(singing, position(singing.stage, 10 + DRIFT_TOLERANCE_SECONDS + 1), context(18_000, [jed, josh]))
      )
      assert.isTrue(large.broadcast)
      assert.strictEqual(large.model.revision, singing.revision + 1)
    })

    it("pauses at the extrapolated position and resumes from it", () => {
      const paused = applied(update(singing, { _tag: "Pause" }, context(20_000, [jed, josh])))
      assert.deepStrictEqual(paused.model.stage._tag === "Singing" && paused.model.stage.position, {
        seconds: 12,
        at: 20_000,
        paused: true
      })
      // Pausing again changes nothing.
      const again = applied(update(paused.model, { _tag: "Pause" }, context(25_000, [jed, josh])))
      assert.isFalse(again.broadcast)
      assert.deepStrictEqual(again.model, paused.model)

      const resumed = applied(update(paused.model, { _tag: "Resume" }, context(30_000, [jed, josh])))
      assert.deepStrictEqual(resumed.model.stage._tag === "Singing" && resumed.model.stage.position, {
        seconds: 12,
        at: 30_000,
        paused: false
      })
      const resumedAgain = applied(update(resumed.model, { _tag: "Resume" }, context(31_000, [jed, josh])))
      assert.isFalse(resumedAgain.broadcast)
    })

    it("rejects pause and resume unless a song is playing", () => {
      assert.deepStrictEqual(update(initialModel, { _tag: "Pause" }, context(0, [])), {
        _tag: "Rejected",
        reason: "NotSinging"
      })
      assert.deepStrictEqual(update(countedIn, { _tag: "Resume" }, context(0, [jed])), {
        _tag: "Rejected",
        reason: "NotSinging"
      })
    })
  })

  describe("results and the next singer", () => {
    const results = run(singing, [[ended(singing.stage), context(200_000, [jed, josh])]])

    it("shows results when the song ends, until a deadline", () => {
      assert.deepStrictEqual(results.stage, { _tag: "Results", entry: jed, take: 1, until: 200_000 + RESULTS_MS })
      assert.deepStrictEqual(deadlineOf(results), Option.some(200_000 + RESULTS_MS))
      assert.isTrue(Option.isNone(deadlineOf(singing)))
    })

    it("ignores ticks before the deadline", () => {
      const early = applied(update(results, { _tag: "Tick" }, context(200_000 + RESULTS_MS - 1, [jed, josh])))
      assert.deepStrictEqual(early.model, results)
      assert.isFalse(early.broadcast)
    })

    it("drops the finished entry and counts the next singer in at the deadline", () => {
      const now = 200_000 + RESULTS_MS
      const next = applied(update(results, { _tag: "Tick" }, context(now, [jed, josh])))
      assert.deepStrictEqual(next.finished, Option.some({ id: jed.id, sung: true }))
      assert.deepStrictEqual(next.model.stage, { _tag: "CountIn", entry: josh, take: 2, startsAt: now + COUNT_IN_MS })
      assert.isTrue(next.broadcast)
    })

    it("goes idle after the last singer", () => {
      const now = 200_000 + RESULTS_MS
      const last = applied(update(results, { _tag: "Tick" }, context(now, [jed])))
      assert.deepStrictEqual(last.finished, Option.some({ id: jed.id, sung: true }))
      assert.deepStrictEqual(last.model.stage, { _tag: "Idle" })
      // A later queue change calls the next singer.
      const later = applied(update(last.model, { _tag: "QueueChanged" }, context(now + 60_000, [ana])))
      assert.deepStrictEqual(later.model.stage, {
        _tag: "CountIn",
        entry: ana,
        take: 2,
        startsAt: now + 60_000 + COUNT_IN_MS
      })
    })
  })

  describe("host controls", () => {
    it("skips the singer on stage in any phase", () => {
      for (const model of [countedIn, singing, run(singing, [[ended(singing.stage), context(9_000, [jed, josh])]])]) {
        const skipped = applied(update(model, { _tag: "Skip" }, context(50_000, [jed, josh])))
        // Skipping the results still counts the song as sung.
        assert.deepStrictEqual(skipped.finished, Option.some({ id: jed.id, sung: model.stage._tag === "Results" }))
        assert.strictEqual(skipped.model.stage._tag, "CountIn")
        assert.strictEqual(skipped.model.stage._tag === "CountIn" && skipped.model.stage.entry.id, josh.id)
      }
    })

    it("rejects skip and restart with nobody on stage", () => {
      assert.deepStrictEqual(update(initialModel, { _tag: "Skip" }, context(0, [])), {
        _tag: "Rejected",
        reason: "NothingOnStage"
      })
      assert.deepStrictEqual(update(initialModel, { _tag: "Restart" }, context(0, [])), {
        _tag: "Rejected",
        reason: "NothingOnStage"
      })
    })

    it("restarts with a new take and count-in, ignoring the old take's reports", () => {
      const restarted = applied(update(singing, { _tag: "Restart" }, context(40_000, [jed, josh])))
      assert.deepStrictEqual(restarted.model.stage, {
        _tag: "CountIn",
        entry: jed,
        take: 2,
        startsAt: 40_000 + COUNT_IN_MS
      })
      // The TV's audio from before the restart ends a moment later.
      const late = applied(update(restarted.model, ended(singing.stage), context(40_100, [jed, josh])))
      assert.deepStrictEqual(late.model, restarted.model)
      assert.isFalse(late.broadcast)
      // The new take starts as usual.
      const again = applied(update(restarted.model, started(restarted.model.stage), context(48_000, [jed, josh])))
      assert.strictEqual(again.model.stage._tag, "Singing")
    })
  })

  describe("reports", () => {
    it("ignores reports about another entry or nobody", () => {
      const other: Event = { _tag: "Report", report: { _tag: "Started", entryId: josh.id, take: 1, seconds: 0 } }
      const outcome = applied(update(countedIn, other, context(9_000, [jed, josh])))
      assert.deepStrictEqual(outcome.model, countedIn)
      const idle = applied(update(initialModel, other, context(9_000, [])))
      assert.deepStrictEqual(idle.model, initialModel)
    })

    it("ignores a position before the song started and a second start", () => {
      const early = applied(update(countedIn, position(countedIn.stage, 3), context(1_000, [jed, josh])))
      assert.deepStrictEqual(early.model, countedIn)
      const twice = applied(update(singing, started(singing.stage, 0), context(60_000, [jed, josh])))
      assert.deepStrictEqual(twice.model, singing)
    })

    it("skips a song the TV can't play", () => {
      const failed = applied(
        update(
          singing,
          report(singing.stage, (entryId, take) => ({ _tag: "Failed", entryId, take, reason: "network" })),
          context(9_000, [jed, josh])
        )
      )
      assert.deepStrictEqual(failed.finished, Option.some({ id: jed.id, sung: false }))
      assert.strictEqual(failed.model.stage._tag === "CountIn" && failed.model.stage.entry.id, josh.id)
    })

    it("goes to results when a song ends during its count-in", () => {
      const outcome = applied(update(countedIn, ended(countedIn.stage), context(3_000, [jed, josh])))
      assert.strictEqual(outcome.model.stage._tag, "Results")
    })
  })

  describe("the entry on stage leaving the queue", () => {
    it("calls the next singer with nothing to drop", () => {
      const outcome = applied(update(singing, { _tag: "QueueChanged" }, context(30_000, [josh, ana])))
      assert.isTrue(Option.isNone(outcome.finished))
      assert.isTrue(outcome.broadcast)
      assert.deepStrictEqual(outcome.model.stage, {
        _tag: "CountIn",
        entry: josh,
        take: 2,
        startsAt: 30_000 + COUNT_IN_MS
      })
    })

    it("doesn't pass a skip or restart on to the singer called in their place", () => {
      for (const event of [{ _tag: "Skip" }, { _tag: "Restart" }] as const) {
        const outcome = applied(update(singing, event, context(30_000, [josh])))
        assert.isTrue(Option.isNone(outcome.finished))
        assert.deepStrictEqual(outcome.model.stage, {
          _tag: "CountIn",
          entry: josh,
          take: 2,
          startsAt: 30_000 + COUNT_IN_MS
        })
      }
    })

    it("still broadcasts when a report about the gone entry changes nothing else", () => {
      const outcome = applied(update(singing, position(singing.stage, 20), context(30_000, [])))
      assert.isTrue(outcome.broadcast)
      assert.deepStrictEqual(outcome.model.stage, { _tag: "Idle" })
    })

    it("still rejects a pause once the stage has moved on", () => {
      assert.deepStrictEqual(update(singing, { _tag: "Pause" }, context(30_000, [josh])), {
        _tag: "Rejected",
        reason: "NotSinging"
      })
    })
  })

  it("counts revisions once per broadcast change", () => {
    const steps: ReadonlyArray<readonly [Event, Context]> = [
      [{ _tag: "QueueChanged" }, context(0, [jed])],
      [{ _tag: "QueueChanged" }, context(1, [jed, josh])],
      [{ _tag: "Skip" }, context(2, [jed, josh])]
    ]
    assert.strictEqual(run(initialModel, steps).revision, 2)
  })
})
