import { NothingOnStage, NotSinging, type PlayerReport, type QueueEntry, QueueState, SessionState } from "@karaoke/api"
import { Clock, Context, Effect, Layer, Option, Scope, Semaphore, Stream, SubscriptionRef } from "effect"
import { KeyShifts } from "../karaoke/keyService.ts"
import { KaraokePrep } from "../karaoke/service.ts"
import { readyToSing, samePreps } from "../karaoke/status.ts"
import { Queue } from "../Queue.ts"
import { deadlineOf, type Event, initialModel, type Model, type Rejection, update } from "./model.ts"

/*
 * Runs the pure session model (`model.ts`): one event at a time, under one
 * lock, so every client sees changes in the same order. Each change goes out
 * as a whole `QueueState` (queue and session together) on `watch`, and host
 * controls answer with the session after their change, whose `revision`
 * tells the caller when the stream has caught up with it.
 */

/** The queue and the session, without the send time (`QueueState.serverTime`). */
interface Snapshot {
  /** The queue as `Queue` has it. */
  readonly queued: ReadonlyArray<QueueEntry>
  /** The same entries, each with its prep status (vocal separation, then its key change). */
  readonly entries: ReadonlyArray<QueueEntry>
  readonly session: SessionState
}

export class Session extends Context.Service<
  Session,
  {
    readonly state: Effect.Effect<SessionState>
    /** The queue and the session now, then again after every change, each stamped as it is sent. */
    readonly watch: Stream.Stream<QueueState>
    readonly pause: Effect.Effect<SessionState, NotSinging>
    readonly resume: Effect.Effect<SessionState, NotSinging>
    readonly skip: Effect.Effect<SessionState, NothingOnStage>
    readonly restart: Effect.Effect<SessionState, NothingOnStage>
    /** The TV's report on the song it plays. Reports about anything else are ignored. */
    report(report: PlayerReport): Effect.Effect<SessionState>
  }
>()("karaoke/Session") {
  /** One session for the room's queue. Needs `Queue`, `KaraokePrep` and `KeyShifts`. */
  static readonly layer = Layer.effect(
    Session,
    Effect.gen(function* () {
      const queue = yield* Queue
      const prep = yield* KaraokePrep
      const keys = yield* KeyShifts
      const annotate = (entries: ReadonlyArray<QueueEntry>) => Effect.flatMap(prep.annotate(entries), keys.annotate)
      const scope = yield* Scope.Scope
      const lock = yield* Semaphore.make(1)

      let model: Model = initialModel
      const toSessionState = () => new SessionState({ revision: model.revision, stage: model.stage })
      const initial = yield* queue.list
      const live = yield* SubscriptionRef.make<Snapshot>({
        queued: initial,
        entries: yield* annotate(initial),
        session: toSessionState()
      })

      // Each deadline gets its own timer. A stale one finds nothing due and
      // changes nothing, so timers are never cancelled.
      const scheduleTick = (deadline: number, now: number) =>
        Effect.sleep(Math.max(0, deadline - now)).pipe(
          Effect.andThen(Effect.suspend(() => apply({ _tag: "Tick" }))),
          Effect.ignore,
          Effect.forkIn(scope)
        )

      const apply = (event: Event): Effect.Effect<SessionState, Rejection> =>
        lock.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const queued = yield* queue.list
              const entries = yield* annotate(queued)
              // A song's turn waits until its backing track is ready (or never will be).
              const outcome = update(model, event, { now, queue: entries, isReady: readyToSing })
              if (outcome._tag === "Rejected") return yield* Effect.fail(outcome.reason)
              const before = model
              model = outcome.model
              if (Option.isSome(outcome.finished)) {
                const { id, sung } = outcome.finished.value
                // Already gone (a host removed it meanwhile) is as good as removed.
                yield* (sung ? queue.sing(id) : queue.remove(id)).pipe(Effect.ignore)
              }
              const latestQueued = Option.isSome(outcome.finished) ? yield* queue.list : queued
              const latest = latestQueued === queued ? entries : yield* annotate(latestQueued)
              const published = yield* SubscriptionRef.get(live)
              if (outcome.broadcast || latestQueued !== published.queued || !samePreps(latest, published.entries)) {
                yield* SubscriptionRef.set(live, { queued: latestQueued, entries: latest, session: toSessionState() })
              }
              const deadline = deadlineOf(model)
              if (Option.isSome(deadline) && !Option.contains(deadlineOf(before), deadline.value)) {
                yield* scheduleTick(deadline.value, now)
              }
              return toSessionState()
            })
          )
        )

      const control = <E>(event: Event, toError: (reason: Rejection) => E) =>
        apply(event).pipe(Effect.mapError(toError))

      // Subscribe before reading the queue, so no change slips between the
      // two. A song's prep status changing is news too: "Preparing… 40%",
      // and its turn once it is ready (in the singer's key).
      yield* Stream.merge(queue.changes, Stream.merge(prep.statuses, keys.changes)).pipe(
        Stream.runForEach(() => apply({ _tag: "QueueChanged" }).pipe(Effect.ignore)),
        Effect.forkScoped({ startImmediately: true })
      )
      // Someone may already be waiting (a queue restored from disk).
      yield* apply({ _tag: "QueueChanged" }).pipe(Effect.ignore)

      // Catch up with the queue now rather than when its change stream gets
      // here, so a read right after a queue change already reflects it.
      const current = apply({ _tag: "QueueChanged" }).pipe(Effect.orDie)

      return Session.of({
        state: current,
        watch: Stream.unwrap(Effect.as(current, SubscriptionRef.changes(live))).pipe(
          Stream.mapEffect((snapshot) =>
            Effect.map(
              Clock.currentTimeMillis,
              (serverTime) => new QueueState({ entries: snapshot.entries, session: snapshot.session, serverTime })
            )
          )
        ),
        pause: control({ _tag: "Pause" }, () => new NotSinging()),
        resume: control({ _tag: "Resume" }, () => new NotSinging()),
        skip: control({ _tag: "Skip" }, () => new NothingOnStage()),
        restart: control({ _tag: "Restart" }, () => new NothingOnStage()),
        // Reports are never rejected: one about anything else changes nothing.
        report: (report) => apply({ _tag: "Report", report }).pipe(Effect.orDie)
      })
    })
  )
}
