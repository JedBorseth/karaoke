import { Command, Query } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { EngineStatus, TrackRequest } from "../../domain/Playback.ts"
import { AudioEngine } from "./AudioEngine.ts"

/*
 * The TV's playback controls as Effect UI Commands and a Query, over
 * `AudioEngine`. A component that runs the show (today TvShell plays the
 * head of the queue; the session flow takes over later) issues these and
 * watches `PlaybackStatus` for `Ended` or `Failed`. None of them know about
 * singers or the queue, and none fail: trouble shows up in the status.
 */

/** The engine's status, live: playback state, whether sound is held back, and the A/V offset. */
export class PlaybackStatus extends Query.StreamService<PlaybackStatus>()("tv/PlaybackStatus", {
  success: EngineStatus,
  idleTimeToLive: "10 seconds"
}) {
  static readonly layer = this.toLayer(AudioEngine.useSync((engine) => () => engine.changes))
}

/** Fetches, decodes and plays a song in place of the current one. */
export class PlayTrack extends Command.Service<PlayTrack>()("tv/PlayTrack", {
  args: TrackRequest.fields,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(AudioEngine.useSync((engine) => (track) => engine.play(track)))
}

export class PausePlayback extends Command.Service<PausePlayback>()("tv/PausePlayback", { mode: "queue" }) {
  static readonly layer = this.toLayer(AudioEngine.useSync((engine) => () => engine.pause))
}

export class ResumePlayback extends Command.Service<ResumePlayback>()("tv/ResumePlayback", { mode: "queue" }) {
  static readonly layer = this.toLayer(AudioEngine.useSync((engine) => () => engine.resume))
}

/** Jumps to `seconds` into the current song. */
export class SeekPlayback extends Command.Service<SeekPlayback>()("tv/SeekPlayback", {
  args: { seconds: Schema.Finite },
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    AudioEngine.useSync(
      (engine) =>
        ({ seconds }) =>
          engine.seek(seconds)
    )
  )
}

export class StopPlayback extends Command.Service<StopPlayback>()("tv/StopPlayback", { mode: "queue" }) {
  static readonly layer = this.toLayer(AudioEngine.useSync((engine) => () => engine.stop))
}

/** Lets the sound out once someone has pressed a key or clicked (browser autoplay policy). */
export class UnlockAudio extends Command.Service<UnlockAudio>()("tv/UnlockAudio") {
  static readonly layer = this.toLayer(AudioEngine.useSync((engine) => () => engine.unlock))
}

/** Moves the A/V offset calibration by `deltaMs` and remembers it on this TV. */
export class AdjustAvOffset extends Command.Service<AdjustAvOffset>()("tv/AdjustAvOffset", {
  args: { deltaMs: Schema.Finite },
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    AudioEngine.useSync(
      (engine) =>
        ({ deltaMs }) =>
          engine.status.pipe(Effect.flatMap((status) => engine.setAvOffset(status.avOffsetMs + deltaMs)))
    )
  )
}

/**
 * Every playback Command and the status Query, with the `AudioEngine` they
 * share (also provided, for mounts that read the song clock). Needs
 * `HttpClient` and `KeyValueStore` from the entry module.
 */
export const PlaybackLive = Layer.mergeAll(
  PlaybackStatus.layer,
  PlayTrack.layer,
  PausePlayback.layer,
  ResumePlayback.layer,
  SeekPlayback.layer,
  StopPlayback.layer,
  UnlockAudio.layer,
  AdjustAvOffset.layer
).pipe(Layer.provideMerge(AudioEngine.layer))
