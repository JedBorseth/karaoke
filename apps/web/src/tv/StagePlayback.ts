import {
  type PlayerReport,
  positionAt,
  type QueueEntryId,
  QueueEntryId as QueueEntryIdSchema,
  type SongId,
  SongId as SongIdSchema,
  type Stage
} from "@karaoke/api"
import { Clock, Context, Data, Effect, Layer, Option, PubSub, Schedule, Semaphore, Stream } from "effect"
import type { PlaybackState } from "../domain/Playback.ts"
import { AudioEngine } from "./audio/AudioEngine.ts"

/*
 * The TV owns playback: it plays the song on stage and tells the server how
 * it goes. Two pieces:
 *
 * - `StagePlayer`, a thin adapter with plain playback commands (play, pause,
 *   resume, seek, stop) and events. `layerAudioEngine` puts it on the TV's
 *   `AudioEngine` (backing track, loudness gain and the lyrics' audio clock).
 * - `StageDirector`, which follows the session's stage on a `StagePlayer`:
 *   it starts the song when the count-in ends, pauses and resumes with the
 *   host, and turns what the player does into `PlayerReport`s.
 */

/** The song couldn't be played. */
export class PlaybackFailed extends Data.TaggedError("PlaybackFailed")<{ readonly reason: string }> {}

/** What a player reports by itself, without being asked, about the track it names. */
export type PlayerEvent =
  | { readonly _tag: "Ended"; readonly trackId: string }
  | { readonly _tag: "Failed"; readonly trackId: string; readonly reason: string }

/** One play of a song: the caller's name for it, the song, its key, and where to start. */
export interface StageTrack {
  readonly trackId: string
  readonly videoId: SongId
  /** Semitones from the song's own key (the queue entry's `keyShift`). */
  readonly keyShift: number
  readonly fromSeconds: number
}

export class StagePlayer extends Context.Service<
  StagePlayer,
  {
    /** Load a song and play it, replacing whatever was loaded. Done once it plays. */
    readonly play: (track: StageTrack) => Effect.Effect<void, PlaybackFailed>
    /**
     * Start loading a song now, to play at `startsAt` (epoch ms), so a
     * count-in hides its download. `play` with the same track then waits for
     * it rather than loading it again. Returns at once.
     */
    readonly cue: (track: StageTrack, startsAt: number) => Effect.Effect<void>
    readonly pause: Effect.Effect<void>
    readonly resume: Effect.Effect<void, PlaybackFailed>
    readonly seek: (seconds: number) => Effect.Effect<void>
    /** Stop and unload the song. */
    readonly stop: Effect.Effect<void>
    /** Seconds into the loaded song. */
    readonly position: Effect.Effect<number>
    /** A track played to its end, or failed while it played. */
    readonly events: Stream.Stream<PlayerEvent>
  }
>()("tv/StagePlayer") {
  /** The player on the TV's `AudioEngine`. */
  static readonly layerAudioEngine = Layer.effect(
    StagePlayer,
    Effect.gen(function* () {
      const engine = yield* AudioEngine
      const playbacks = engine.changes.pipe(Stream.map((status) => status.playback))
      return StagePlayer.of({
        play: ({ trackId, videoId, keyShift, fromSeconds }) =>
          Effect.gen(function* () {
            yield* engine.play({ trackId, videoId, keyShift, startAtSeconds: fromSeconds })
            // `changes` starts with the status now, so the outcome can't slip past.
            const outcome = yield* playbacks.pipe(
              Stream.filter((state) => state._tag !== "Idle" && state._tag !== "Loading" && state.trackId === trackId),
              Stream.runHead
            )
            if (Option.isSome(outcome) && outcome.value._tag === "Failed") {
              return yield* new PlaybackFailed({ reason: outcome.value.reason })
            }
          }),
        cue: ({ trackId, videoId, keyShift, fromSeconds }, startsAt) =>
          engine.play({ trackId, videoId, keyShift, startAtSeconds: fromSeconds, startsAtEpochMs: startsAt }),
        pause: engine.pause,
        resume: engine.resume,
        seek: engine.seek,
        stop: engine.stop,
        position: Effect.flatMap(engine.status, ({ playback }) =>
          playback._tag === "Paused"
            ? Effect.succeed(playback.positionSeconds)
            : Effect.sync(() => engine.positionAt(performance.now())?.seconds ?? 0)
        ),
        events: playbacks.pipe(
          Stream.map(playerEventOf),
          Stream.filter((event): event is PlayerEvent => event !== undefined),
          Stream.changesWith((a, b) => a._tag === b._tag && a.trackId === b.trackId)
        )
      })
    })
  )
}

/** The event an engine state reports, if it is an end or a failure. */
export const playerEventOf = (state: PlaybackState): PlayerEvent | undefined => {
  switch (state._tag) {
    case "Ended":
      return { _tag: "Ended", trackId: state.trackId }
    case "Failed":
      return { _tag: "Failed", trackId: state.trackId, reason: state.reason }
    default:
      return undefined
  }
}

/** The player's name for one take of a queue entry. */
export const trackIdOf = (entryId: QueueEntryId, take: number) => `${entryId}/${take}`

/**
 * The song the stage wants played, on this device's clock: at `seconds` at
 * `at` (epoch ms), playing unless `paused`. A count-in is the song at 0 at
 * the moment the count-in ends, not started yet.
 */
export interface Cue {
  readonly entryId: QueueEntryId
  readonly take: number
  readonly videoId: SongId
  /** The key the singer asked for. It can't change while they're on stage. */
  readonly keyShift: number
  readonly seconds: number
  readonly at: number
  readonly paused: boolean
  /** Start the song at `at` and report `Started`. */
  readonly countIn: boolean
}

export const cueOf = (stage: Stage): Cue | undefined => {
  switch (stage._tag) {
    case "CountIn":
      return {
        entryId: stage.entry.id,
        take: stage.take,
        videoId: stage.entry.song.videoId,
        keyShift: stage.entry.keyShift,
        seconds: 0,
        at: stage.startsAt,
        paused: false,
        countIn: true
      }
    case "Singing":
      return {
        entryId: stage.entry.id,
        take: stage.take,
        videoId: stage.entry.song.videoId,
        keyShift: stage.entry.keyShift,
        ...stage.position,
        countIn: false
      }
    case "Idle":
    case "Results":
      return undefined
  }
}

/** A cue as Subscription deps (`null` for none), which only take plain values. */
export type CueDeps = readonly [string, number, string, number, number, number, boolean, boolean] | null

export const cueDeps = (cue: Cue | undefined): CueDeps =>
  cue === undefined
    ? null
    : [cue.entryId, cue.take, cue.videoId, cue.keyShift, cue.seconds, cue.at, cue.paused, cue.countIn]

export const cueFromDeps = (deps: CueDeps): Cue | undefined =>
  deps === null
    ? undefined
    : {
        entryId: QueueEntryIdSchema.make(deps[0]),
        take: deps[1],
        videoId: SongIdSchema.make(deps[2]),
        keyShift: deps[3],
        seconds: deps[4],
        at: deps[5],
        paused: deps[6],
        countIn: deps[7]
      }

/** How often the TV tells the server where the song is while it plays. */
export const POSITION_REPORT_INTERVAL = "5 seconds"

/** What the director has loaded on the player. */
interface Loaded {
  readonly entryId: QueueEntryId
  readonly take: number
  /** The song is playing or paused (the count-in is over). */
  readonly started: boolean
  readonly paused: boolean
  /** It ended or failed; following the same take again leaves it be. */
  readonly done: boolean
}

export class StageDirector extends Context.Service<
  StageDirector,
  {
    /** Make the player match the stage's cue (`undefined`: nothing playing). Safe to repeat. */
    readonly follow: (cue: Cue | undefined) => Effect.Effect<void>
    /** What to tell the server about the song, as it happens. */
    readonly reports: Stream.Stream<PlayerReport>
  }
>()("tv/StageDirector") {
  /** Needs a `StagePlayer`. */
  static readonly layer = Layer.effect(
    StageDirector,
    Effect.gen(function* () {
      const player = yield* StagePlayer
      const reports = yield* PubSub.unbounded<PlayerReport>()
      const lock = yield* Semaphore.make(1)
      let loaded: Loaded | undefined

      const publish = (report: PlayerReport) => PubSub.publish(reports, report)
      const reportPosition = Effect.gen(function* () {
        if (loaded === undefined || !loaded.started || loaded.done) return
        const seconds = Math.max(0, yield* player.position)
        yield* publish({ _tag: "Position", entryId: loaded.entryId, take: loaded.take, seconds })
      })
      const fail = (current: Loaded, reason: string) =>
        Effect.gen(function* () {
          loaded = { ...current, done: true }
          yield* publish({ _tag: "Failed", entryId: current.entryId, take: current.take, reason })
        })

      /**
       * Start the loaded song at the cue's position, now. Only the wait for
       * the song to load can be interrupted (by the next cue).
       */
      const start = (cue: Cue) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const current: Loaded = { entryId: cue.entryId, take: cue.take, started: true, paused: false, done: false }
            const now = yield* Clock.currentTimeMillis
            const from = cue.countIn ? 0 : positionAt(cue, now)
            const played = yield* Effect.result(
              restore(
                player.play({
                  trackId: trackIdOf(cue.entryId, cue.take),
                  videoId: cue.videoId,
                  keyShift: cue.keyShift,
                  fromSeconds: from
                })
              )
            )
            if (played._tag === "Failure") return yield* fail(current, played.failure.reason)
            loaded = current
            if (cue.countIn) {
              yield* publish({ _tag: "Started", entryId: cue.entryId, take: cue.take, seconds: 0 })
            } else if (cue.paused) {
              yield* player.pause
              loaded = { ...current, paused: true }
            }
            // Joining a song already under way: the server re-anchors on the TV.
            if (!cue.countIn) yield* reportPosition
          })
        )

      const follow = (cue: Cue | undefined): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (cue === undefined) {
            if (loaded !== undefined) yield* player.stop
            loaded = undefined
            return
          }
          const same = loaded !== undefined && loaded.entryId === cue.entryId && loaded.take === cue.take
          if (same && loaded !== undefined && (loaded.started || loaded.done)) {
            if (loaded.done) return
            if (cue.paused && !loaded.paused) {
              yield* player.pause
              loaded = { ...loaded, paused: true }
              yield* reportPosition
            } else if (!cue.paused && loaded.paused) {
              const current = loaded
              const resumed = yield* Effect.result(player.resume)
              if (resumed._tag === "Failure") return yield* fail(current, resumed.failure.reason)
              loaded = { ...current, paused: false }
            }
            return
          }
          if (!same) {
            if (loaded !== undefined) yield* player.stop
            loaded = { entryId: cue.entryId, take: cue.take, started: false, paused: cue.paused, done: false }
          }
          if (cue.countIn) {
            // Load the song during the count-in, so it starts on the beat, then
            // wait the count-in out; a new cue interrupts the wait.
            yield* player.cue(
              {
                trackId: trackIdOf(cue.entryId, cue.take),
                videoId: cue.videoId,
                keyShift: cue.keyShift,
                fromSeconds: 0
              },
              cue.at
            )
            const now = yield* Clock.currentTimeMillis
            yield* Effect.sleep(Math.max(0, cue.at - now))
          }
          yield* start(cue)
        }).pipe(lock.withPermit)

      const onPlayerEvent = (event: PlayerEvent) =>
        lock.withPermit(
          Effect.gen(function* () {
            if (loaded === undefined || !loaded.started || loaded.done) return
            // Old news about an earlier song or take.
            if (event.trackId !== trackIdOf(loaded.entryId, loaded.take)) return
            const current = loaded
            if (event._tag === "Ended") {
              loaded = { ...current, done: true }
              yield* publish({ _tag: "Ended", entryId: current.entryId, take: current.take })
            } else {
              yield* fail(current, event.reason)
            }
          })
        )

      yield* player.events.pipe(Stream.runForEach(onPlayerEvent), Effect.forkScoped({ startImmediately: true }))
      yield* Effect.repeat(
        lock.withPermit(Effect.suspend(() => (loaded?.paused === false ? reportPosition : Effect.void))),
        Schedule.spaced(POSITION_REPORT_INTERVAL)
      ).pipe(Effect.forkScoped)

      return StageDirector.of({ follow, reports: Stream.fromPubSub(reports) })
    })
  )

  /** The director on the TV's `AudioEngine`, which it needs. */
  static readonly layerAudioEngine = StageDirector.layer.pipe(Layer.provide(StagePlayer.layerAudioEngine))
}
