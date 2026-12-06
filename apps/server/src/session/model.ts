// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { onStage, type PlayerReport, positionAt, type QueueEntry, type QueueEntryId, type Stage } from "@karaoke/api"
import { Match, Option } from "effect"

/*
 * The karaoke session's transitions, kept pure so they can be tested without
 * HTTP or clocks: idle → count-in → singing → results → the next singer.
 * `Session.ts` runs them one at a time and carries out what they ask for.
 *
 * The entry on stage stays in the queue until its turn is over; the queue's
 * other entries are who's up next, in order. Ending a turn asks the queue to
 * drop the entry (`Outcome.finished`), as sung when the song was sung through.
 */

/** How long a singer gets to reach the mic before their song starts. */
export const COUNT_IN_MS = 8_000
/** How long the TV shows how a song went before the next singer's count-in. */
export const RESULTS_MS = 10_000
/**
 * A position report this far off what clients were last told goes out to
 * them all; closer ones only update the server's anchor.
 */
export const DRIFT_TOLERANCE_SECONDS = 0.3

export interface Model {
  readonly revision: number
  /** The take of the latest count-in; the next one gets `take + 1`. */
  readonly take: number
  readonly stage: Stage
}

export const initialModel: Model = { revision: 0, take: 0, stage: { _tag: "Idle" } }

/** What changes the session. */
export type Event =
  /** The queue changed (an entry was added, removed or moved). */
  | { readonly _tag: "QueueChanged" }
  /** A deadline (`deadlineOf`) may have passed. */
  | { readonly _tag: "Tick" }
  | { readonly _tag: "Pause" }
  | { readonly _tag: "Resume" }
  | { readonly _tag: "Skip" }
  | { readonly _tag: "Restart" }
  | { readonly _tag: "Report"; readonly report: PlayerReport }

/** What the session knows about the world when an event arrives. */
export interface Context {
  /** Epoch ms. */
  readonly now: number
  /** The queue as it is now, the entry on stage included. */
  readonly queue: ReadonlyArray<QueueEntry>
  /** Whether an entry's song can be sung yet. Its turn waits until it can. */
  readonly isReady: (entry: QueueEntry) => boolean
}

/** Why a host control didn't apply. */
export type Rejection = "NotSinging" | "NothingOnStage"

export type Outcome =
  | {
      readonly _tag: "Applied"
      readonly model: Model
      /** Clients need the new state. False for a quiet re-anchor or nothing at all. */
      readonly broadcast: boolean
      /** An entry whose turn is over, for the queue to drop. */
      readonly finished: Option.Option<Finished>
    }
  | { readonly _tag: "Rejected"; readonly reason: Rejection }

/** An entry whose turn is over. `sung`: its song played to the end (not skipped or failed). */
export interface Finished {
  readonly id: QueueEntryId
  readonly sung: boolean
}

const quiet = (model: Model): Outcome => ({ _tag: "Applied", model, broadcast: false, finished: Option.none() })

const changed = (model: Model, finished: Option.Option<Finished> = Option.none()): Outcome => ({
  _tag: "Applied",
  model: { ...model, revision: model.revision + 1 },
  broadcast: true,
  finished
})

const rejected = (reason: Rejection): Outcome => ({ _tag: "Rejected", reason })

/** When the session next needs a `Tick`, if it does. */
export const deadlineOf = (model: Model): Option.Option<number> =>
  model.stage._tag === "Results" ? Option.some(model.stage.until) : Option.none()

/** Count `entry` in, as a new take. */
const countIn = (model: Model, entry: QueueEntry, now: number): Model => ({
  ...model,
  take: model.take + 1,
  stage: { _tag: "CountIn", entry, take: model.take + 1, startsAt: now + COUNT_IN_MS }
})

/**
 * Put the queue's next singer on stage when nobody is on it. The queue's
 * first entry goes next, once its song is ready; until then the stage
 * stays idle (later entries don't jump ahead of it).
 */
const callNext = (model: Model, queue: ReadonlyArray<QueueEntry>, context: Context): Model => {
  if (model.stage._tag !== "Idle") return model
  const next = queue[0]
  return next !== undefined && context.isReady(next) ? countIn(model, next, context.now) : model
}

/** End the current turn: the entry leaves the queue and the next singer is called. */
const finish = (model: Model, entry: QueueEntry, context: Context, sung: boolean): Outcome => {
  const remaining = context.queue.filter((queued) => queued.id !== entry.id)
  return changed(
    callNext({ ...model, stage: { _tag: "Idle" } }, remaining, context),
    Option.some({ id: entry.id, sung })
  )
}

/** Whether a report is about the song and take on stage now. */
const isAbout = (stage: Stage, report: PlayerReport): boolean =>
  stage._tag !== "Idle" && stage.entry.id === report.entryId && stage.take === report.take

/**
 * The model with the entry on stage taken off it, when that entry has left
 * the queue (removed by a host, or popped), and the next singer called.
 * `undefined` when the entry on stage is still queued.
 */
const withoutRemovedEntry = (model: Model, context: Context): Model | undefined => {
  const current = onStage(model.stage)
  if (current === undefined || context.queue.some((entry) => entry.id === current.id)) return undefined
  return callNext({ ...model, stage: { _tag: "Idle" } }, context.queue, context)
}

export const update = (model: Model, event: Event, context: Context): Outcome => {
  const afterRemoval = withoutRemovedEntry(model, context)
  if (afterRemoval === undefined) return transition(model, event, context)
  // Skipping or restarting a singer who already left is done: it must not
  // land on the singer called in their place.
  if (event._tag === "Skip" || event._tag === "Restart") return changed(afterRemoval)
  const outcome = transition(afterRemoval, event, context)
  return outcome._tag === "Applied" && !outcome.broadcast ? changed(outcome.model, outcome.finished) : outcome
}

const transition = (model: Model, event: Event, context: Context): Outcome => {
  const { now } = context
  const { stage } = model

  return Match.value(event).pipe(
    Match.withReturnType<Outcome>(),
    Match.tagsExhaustive({
      QueueChanged: () => {
        const next = callNext(model, context.queue, context)
        return next === model ? quiet(model) : changed(next)
      },

      Tick: () =>
        stage._tag === "Results" && now >= stage.until ? finish(model, stage.entry, context, true) : quiet(model),

      Pause: () => {
        if (stage._tag !== "Singing") return rejected("NotSinging")
        if (stage.position.paused) return quiet(model)
        return changed({
          ...model,
          stage: { ...stage, position: { seconds: positionAt(stage.position, now), at: now, paused: true } }
        })
      },

      Resume: () => {
        if (stage._tag !== "Singing") return rejected("NotSinging")
        if (!stage.position.paused) return quiet(model)
        return changed({
          ...model,
          stage: { ...stage, position: { seconds: stage.position.seconds, at: now, paused: false } }
        })
      },

      // Skipping the results still counts the song as sung.
      Skip: () =>
        stage._tag === "Idle"
          ? rejected("NothingOnStage")
          : finish(model, stage.entry, context, stage._tag === "Results"),

      Restart: () => (stage._tag === "Idle" ? rejected("NothingOnStage") : changed(countIn(model, stage.entry, now))),

      Report: ({ report }) => {
        if (stage._tag === "Idle" || !isAbout(stage, report)) return quiet(model)
        return Match.value(report).pipe(
          Match.withReturnType<Outcome>(),
          Match.tagsExhaustive({
            Started: ({ seconds }) =>
              stage._tag === "CountIn"
                ? changed({
                    ...model,
                    stage: {
                      _tag: "Singing",
                      entry: stage.entry,
                      take: stage.take,
                      position: { seconds, at: now, paused: false }
                    }
                  })
                : quiet(model),

            // The TV's clock is the song's: re-anchor on it. Others hear of it
            // only when they would have drifted noticeably.
            Position: ({ seconds }) => {
              if (stage._tag !== "Singing") return quiet(model)
              const anchored: Model = {
                ...model,
                stage: { ...stage, position: { ...stage.position, seconds, at: now } }
              }
              const drift = Math.abs(positionAt(stage.position, now) - seconds)
              return drift > DRIFT_TOLERANCE_SECONDS ? changed(anchored) : quiet(anchored)
            },

            Ended: () =>
              stage._tag === "Singing" || stage._tag === "CountIn"
                ? changed({
                    ...model,
                    stage: { _tag: "Results", entry: stage.entry, take: stage.take, until: now + RESULTS_MS }
                  })
                : quiet(model),

            // A song that can't play is skipped, so the night goes on.
            Failed: () =>
              stage._tag === "Singing" || stage._tag === "CountIn"
                ? finish(model, stage.entry, context, false)
                : quiet(model)
          })
        )
      }
    })
  )
}
