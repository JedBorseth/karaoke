import { Schema } from "effect"
import { QueueEntry, QueueEntryId } from "./Queue.ts"

/*
 * The karaoke session: who is on stage and how far into their song. The
 * server decides who sings next; the TV plays the song and reports how it
 * goes (`PlayerReport`). Every change goes to every client as a whole
 * `QueueState` on `GET /queue/events`.
 */

/** Milliseconds since the Unix epoch, on the server's clock. */
export const EpochMillis = Schema.Finite

/** Seconds into a song. */
export const SongSeconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Counts every time a song is started (a count-in), so a report the TV sent
 * for an earlier attempt at the same song, such as before a restart, is ignored.
 */
export const Take = Schema.Natural

/**
 * Where the song was at a moment (`seconds` at `at`). While it plays, it is
 * `seconds + (now - at) / 1000` now; while paused, it stays at `seconds`.
 */
export const PlaybackPosition = Schema.Struct({
  seconds: SongSeconds,
  at: EpochMillis,
  paused: Schema.Boolean
})
export type PlaybackPosition = typeof PlaybackPosition.Type

/**
 * What the stage is doing:
 *
 * - `Idle`: nobody is up (the queue is empty, or its next song isn't ready).
 * - `CountIn`: the singer is getting to the mic; the TV starts the song at `startsAt`.
 * - `Singing`: the TV is playing the song.
 * - `Results`: the song is over; the next singer is counted in at `until`.
 *
 * The entry on stage stays in the queue until its turn ends, so a restart
 * of the server gives the singer their turn again.
 */
export const Stage = Schema.TaggedUnion({
  Idle: {},
  CountIn: { entry: QueueEntry, take: Take, startsAt: EpochMillis },
  Singing: { entry: QueueEntry, take: Take, position: PlaybackPosition },
  Results: { entry: QueueEntry, take: Take, until: EpochMillis }
})
export type Stage = typeof Stage.Type

/** The entry on stage, if anyone is on it. */
export const onStage = (stage: Stage): QueueEntry | undefined => (stage._tag === "Idle" ? undefined : stage.entry)

/** The song's position at `now` (epoch ms on the same clock as `position.at`). */
export const positionAt = (position: PlaybackPosition, now: number): number =>
  position.paused ? position.seconds : position.seconds + Math.max(0, now - position.at) / 1000

export class SessionState extends Schema.Class<SessionState>("SessionState")({
  /**
   * Goes up by one with every change everybody is sent. A client that made a
   * change knows its change has reached it once it sees this revision.
   */
  revision: Schema.Natural,
  stage: Stage
}) {}

/** The queue and the session together: each event on `GET /queue/events`. */
export class QueueState extends Schema.Class<QueueState>("QueueState")({
  /** Every queued entry, in order, the one on stage included. */
  entries: Schema.Array(QueueEntry),
  session: SessionState,
  /**
   * The server's clock when this was sent, so a client can turn the stage's
   * times into its own clock's.
   */
  serverTime: EpochMillis
}) {}

/**
 * What the TV tells the server about the song it plays. Each names the entry
 * and take it is about; the server ignores one about anything else.
 */
export const PlayerReport = Schema.TaggedUnion({
  /** The song started playing at `seconds` (the end of a count-in). */
  Started: { entryId: QueueEntryId, take: Take, seconds: SongSeconds },
  /** The song is at `seconds` now. Sent every few seconds while it plays. */
  Position: { entryId: QueueEntryId, take: Take, seconds: SongSeconds },
  /** The song played to its end. */
  Ended: { entryId: QueueEntryId, take: Take },
  /** The song can't be played (it didn't load, or the audio failed). */
  Failed: { entryId: QueueEntryId, take: Take, reason: Schema.String }
})
export type PlayerReport = typeof PlayerReport.Type

/** Move a queue entry to just before another, or to the end (`before: null`). */
export const MoveEntry = Schema.Struct({
  before: Schema.NullOr(QueueEntryId)
})
export type MoveEntry = typeof MoveEntry.Type

/** Pause and resume need a song playing. */
export class NotSinging extends Schema.TaggedError<NotSinging>()("NotSinging", {}, { httpApiStatus: 409 }) {}

/** Skip and restart need someone on stage. */
export class NothingOnStage extends Schema.TaggedError<NothingOnStage>()(
  "NothingOnStage",
  {},
  { httpApiStatus: 409 }
) {}
