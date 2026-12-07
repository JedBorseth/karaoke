import { Loudness, type SongId } from "@karaoke/api"
import { Clock, Context, Data, Effect, Fiber, FiberHandle, Layer, Option, PubSub, Schema, Stream } from "effect"
import { HttpClient, type HttpClientError, HttpClientResponse } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { AudioOutput } from "../../audio/AudioOutput.ts"
import { MicInput } from "../../audio/MicInput.ts"
import {
  clampAvOffset,
  type EngineStatus,
  linearGain,
  loudnessUrl,
  type PlaybackState,
  type TrackRequest,
  type TrackSource,
  trackIdOf,
  trackUrls
} from "../../domain/Playback.ts"
import {
  audibleContextTime,
  emptyOutputClock,
  estimatedAudibleContextTime,
  heardSongSeconds,
  type OutputClock,
  observeOutput,
  pauseAt,
  playingSongSecondsAt,
  startAt,
  stopped,
  type Transport
} from "./songClock.ts"

/** Where the song is for the room, at one `performance.now()`. */
export interface SongPosition {
  readonly trackId: string
  readonly videoId: SongId
  /** Seconds into the song the room hears now, after the A/V offset. */
  readonly seconds: number
  readonly durationSeconds: number
  readonly playing: boolean
}

/** The song the engine renders at one AudioContext time. */
export interface RenderedSong {
  readonly trackId: string
  readonly videoId: SongId
  readonly seconds: number
}

/**
 * The Web Audio graph the engine plays through. Other sources, such as the
 * singers' microphones, connect to `master` to reach the speakers with the
 * song.
 */
export interface AudioGraph {
  readonly context: AudioContext
  /** Everything the room hears, on its way to the speakers. */
  readonly master: GainNode
  /** The backing track, with its loudness gain, on its way into `master`. */
  readonly music: GainNode
}

/** The TV remembers its A/V offset calibration in localStorage. */
export const avOffsetKey = "karaoke.tv.avOffsetMs"

/**
 * Plays backing tracks on the TV with a sample-accurate clock for the lyrics.
 *
 * It owns one `AudioContext` for as long as the TV page is up, fetches and
 * decodes each song, and plays it through an `AudioBufferSourceNode`, so a
 * start, seek or resume lands on an exact sample. The commands never fail:
 * problems show up as a `Failed` playback in `changes`, next to every other
 * state change. It knows nothing about the queue; callers name each track.
 */
export class AudioEngine extends Context.Service<
  AudioEngine,
  {
    /** The status now. */
    readonly status: Effect.Effect<EngineStatus>
    /** The status now, then after every change. */
    readonly changes: Stream.Stream<EngineStatus>
    /**
     * Fetches, decodes and plays a song, replacing whatever was playing. Asking
     * again for the track that is already loading or playing does nothing.
     * Returns once loading has started; follow `changes` for the rest.
     */
    readonly play: (track: TrackRequest) => Effect.Effect<void>
    readonly pause: Effect.Effect<void>
    readonly resume: Effect.Effect<void>
    /** Jumps to `seconds` into the song, playing or paused. */
    readonly seek: (seconds: number) => Effect.Effect<void>
    /** Stops and forgets the current track. */
    readonly stop: Effect.Effect<void>
    /** Lets the sound out after the browser held it back for want of a key press or click. */
    readonly unlock: Effect.Effect<void>
    /** Sets the A/V offset calibration, in milliseconds, and remembers it on this TV. */
    readonly setAvOffset: (ms: number) => Effect.Effect<void>
    /**
     * Where the song is at `performanceNow` (a `requestAnimationFrame`
     * timestamp), or `undefined` when nothing is loaded. Synchronous, for
     * frame loops.
     */
    readonly positionAt: (performanceNow: number) => SongPosition | undefined
    /**
     * What the engine renders at AudioContext time `contextTime` (before any
     * output latency or A/V offset), while the song plays: `undefined` when
     * paused, stopped, or before the start. Synchronous, for placing the
     * mics' pitch frames on the song.
     */
    readonly renderedAt: (contextTime: number) => RenderedSong | undefined
    /** The audio graph, for other sources to join. `None` where the browser has no Web Audio. */
    readonly graph: Option.Option<AudioGraph>
  }
>()("karaoke/AudioEngine") {
  /**
   * The engine in the browser, or one that reports every track as failed
   * where there's no `AudioContext` (tests in Node, very old browsers).
   * Needs `HttpClient` and `KeyValueStore`, which the entry module provides.
   */
  static readonly layer = Layer.effect(
    AudioEngine,
    Effect.suspend(() => (typeof AudioContext === "undefined" ? makeUnavailable : makeBrowser))
  )
}

/**
 * The engine's AudioContext and master bus as the `AudioOutput` the mic
 * monitor (`MicInput`) plays through, so the singers' voices and the song
 * share one context and one clock. Where the engine has no Web Audio graph
 * it falls back to a standalone context.
 */
export const AudioOutputFromEngine = Layer.unwrap(
  AudioEngine.use((engine) =>
    Effect.succeed(
      Option.match(engine.graph, {
        onNone: () => AudioOutput.layerStandalone,
        onSome: ({ context, master }) => AudioOutput.layerFrom(context, master)
      })
    )
  )
)

/**
 * Live `MicInput` wired onto the TV's `AudioEngine` through
 * `AudioOutputFromEngine`: vocals feed the engine's `master` bus alongside
 * (not through) the `music` bus's loudness gain, sharing one `AudioContext`
 * and exposing post-HPF, pre-reverb pitch tap nodes. Where the engine has no
 * Web Audio graph and `AudioContext` is absent (headless Node tests), it falls
 * back to `MicInput.layerUnavailable`.
 */
export const MicInputFromEngine: Layer.Layer<MicInput, never, AudioEngine> = Layer.unwrap(
  AudioEngine.use((engine) =>
    Effect.succeed(
      Option.isNone(engine.graph) && typeof AudioContext === "undefined"
        ? MicInput.layerUnavailable
        : MicInput.layerBrowser.pipe(Layer.provide(AudioOutputFromEngine))
    )
  )
)

/** A song's audio couldn't be fetched or decoded. */
class TrackUnavailable extends Data.TaggedError("TrackUnavailable")<{ readonly message: string }> {}

/** Sources start this long after they're asked to, so the start lands on a known sample. */
const startLeadSeconds = 0.05

/** After the song is decoded, how long to wait for its loudness before playing at 0 dB. */
const loudnessGraceTime = "3 seconds"

const decodeOffset = Schema.decodeUnknownOption(Schema.FiniteFromString)

const loadAvOffset = (store: KeyValueStore.KeyValueStore) =>
  store.get(avOffsetKey).pipe(
    Effect.map((stored) =>
      stored === undefined ? 0 : Option.match(decodeOffset(stored), { onNone: () => 0, onSome: clampAvOffset })
    ),
    Effect.orElseSucceed(() => 0)
  )

const makeBrowser = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient
  const store = yield* KeyValueStore.KeyValueStore
  const loader = yield* FiberHandle.make<void>()
  const pubsub = yield* PubSub.unbounded<EngineStatus>({ replay: 1 })

  let avOffsetMs = yield* loadAvOffset(store)
  let playback: PlaybackState = { _tag: "Idle" }
  let transport: Transport = stopped
  let clock: OutputClock = emptyOutputClock
  let track:
    | {
        readonly trackId: string
        readonly videoId: SongId
        readonly source: TrackSource
        readonly keyShift: number
        readonly buffer: AudioBuffer
      }
    | undefined
  let node: AudioBufferSourceNode | undefined

  // `latencyHint: 0` asks for the smallest output buffer the device allows.
  const context = yield* Effect.acquireRelease(
    Effect.sync(() => new AudioContext({ latencyHint: 0 })),
    (context) => Effect.tryPromise(() => context.close()).pipe(Effect.ignore)
  )
  const master = context.createGain()
  master.connect(context.destination)
  const music = context.createGain()
  music.connect(master)

  const statusNow = (): EngineStatus => ({ playback, suspended: context.state === "suspended", avOffsetMs })
  const publish = () => {
    PubSub.publishUnsafe(pubsub, statusNow())
  }
  const setPlayback = (next: PlaybackState) => {
    playback = next
    publish()
  }

  // The browser may hold the sound back until someone interacts with the page.
  const wake = () => {
    if (context.state === "suspended") context.resume().catch(() => undefined)
  }

  const stopNode = () => {
    const playing = node
    node = undefined
    if (playing === undefined) return
    playing.onended = null
    try {
      playing.stop()
    } catch {
      // Never started: nothing to stop.
    }
    playing.disconnect()
  }

  context.onstatechange = publish
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      context.onstatechange = null
      stopNode()
    })
  )
  publish()

  /** Plays the loaded track from `songSeconds`. */
  const startNode = (songSeconds: number) => {
    const loaded = track
    if (loaded === undefined) return
    stopNode()
    const source = context.createBufferSource()
    source.buffer = loaded.buffer
    source.connect(music)
    const running = startAt(context.currentTime, songSeconds, loaded.buffer.duration, startLeadSeconds)
    source.onended = () => {
      if (node !== source) return
      node = undefined
      transport = stopped
      setPlayback({ _tag: "Ended", trackId: loaded.trackId, videoId: loaded.videoId })
    }
    source.start(running.startContextTime, running.startSongSeconds)
    node = source
    transport = running
    setPlayback({
      _tag: "Playing",
      trackId: loaded.trackId,
      videoId: loaded.videoId,
      source: loaded.source,
      keyShift: loaded.keyShift,
      durationSeconds: loaded.buffer.duration
    })
  }

  const fetchAudio = (url: string) =>
    client.get(url).pipe(
      Effect.flatMap((response): Effect.Effect<ArrayBuffer, TrackUnavailable | HttpClientError.HttpClientError> => {
        // A dev server answers unknown paths with its HTML page.
        const type = response.headers["content-type"] ?? ""
        return response.status === 200 && !type.startsWith("text/")
          ? response.arrayBuffer
          : Effect.fail(new TrackUnavailable({ message: `${url} answered ${response.status}` }))
      }),
      Effect.flatMap((data) => Effect.tryPromise(() => context.decodeAudioData(data))),
      Effect.mapError((error) => new TrackUnavailable({ message: error.message }))
    )

  /** The first of the song's recordings that loads. */
  const fetchFirst = (request: TrackRequest) =>
    Effect.gen(function* () {
      let reason = "no recording to try"
      for (const { source, keyShift, url } of trackUrls(request.videoId, request.prefer, request.keyShift)) {
        const fetched = yield* Effect.result(fetchAudio(url))
        if (fetched._tag === "Success") return { source, keyShift, buffer: fetched.success }
        reason = fetched.failure.message
      }
      return yield* new TrackUnavailable({ message: reason })
    })

  const loudnessGain = (videoId: SongId) =>
    client.get(loudnessUrl(videoId)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Loudness)),
      Effect.map((loudness) => linearGain(loudness.gainDb)),
      Effect.orElseSucceed(() => 1)
    )

  const load = (request: TrackRequest) =>
    Effect.gen(function* () {
      const gain = yield* Effect.forkChild(loudnessGain(request.videoId))
      const { source, keyShift, buffer } = yield* fetchFirst(request)
      const factor = yield* Fiber.join(gain).pipe(
        Effect.timeoutOption(loudnessGraceTime),
        Effect.map(Option.getOrElse(() => 1))
      )
      // Cued during a count-in: loaded early, it waits for the count-in to end.
      if (request.startsAtEpochMs !== undefined) {
        const wait = request.startsAtEpochMs - (yield* Clock.currentTimeMillis)
        if (wait > 0) yield* Effect.sleep(wait)
      }
      yield* Effect.sync(() => {
        music.gain.setValueAtTime(factor, context.currentTime)
        track = { trackId: request.trackId, videoId: request.videoId, source, keyShift, buffer }
        wake()
        startNode(request.startAtSeconds ?? 0)
      })
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          setPlayback({ _tag: "Failed", trackId: request.trackId, videoId: request.videoId, reason: error.message })
        )
      )
    )

  const forget = () => {
    stopNode()
    transport = stopped
    track = undefined
  }

  return AudioEngine.of({
    status: Effect.sync(statusNow),
    changes: Stream.fromPubSub(pubsub),
    play: (request) =>
      Effect.suspend(() => {
        const busy = playback._tag === "Loading" || playback._tag === "Playing" || playback._tag === "Paused"
        if (busy && trackIdOf(playback) === request.trackId) return Effect.void
        forget()
        wake()
        setPlayback({ _tag: "Loading", trackId: request.trackId, videoId: request.videoId })
        return FiberHandle.run(loader, load(request)).pipe(Effect.asVoid)
      }),
    pause: Effect.sync(() => {
      if (playback._tag !== "Playing") return
      const { trackId, videoId, source, keyShift, durationSeconds } = playback
      transport = pauseAt(transport, context.currentTime)
      stopNode()
      const positionSeconds = transport._tag === "Paused" ? transport.songSeconds : 0
      setPlayback({ _tag: "Paused", trackId, videoId, source, keyShift, durationSeconds, positionSeconds })
    }),
    resume: Effect.sync(() => {
      if (playback._tag !== "Paused") return
      wake()
      startNode(playback.positionSeconds)
    }),
    seek: (seconds) =>
      Effect.sync(() => {
        if (playback._tag === "Playing") {
          startNode(seconds)
        } else if (playback._tag === "Paused" && transport._tag === "Paused") {
          const positionSeconds = Math.min(transport.durationSeconds, Math.max(0, seconds))
          transport = { ...transport, songSeconds: positionSeconds }
          setPlayback({ ...playback, positionSeconds })
        }
      }),
    stop: FiberHandle.clear(loader).pipe(
      Effect.andThen(
        Effect.sync(() => {
          forget()
          setPlayback({ _tag: "Idle" })
        })
      )
    ),
    unlock: Effect.sync(wake),
    setAvOffset: (ms) =>
      Effect.suspend(() => {
        avOffsetMs = clampAvOffset(ms)
        publish()
        return store.set(avOffsetKey, String(avOffsetMs)).pipe(Effect.ignore)
      }),
    positionAt: (performanceNow) => {
      const loaded = track
      if (loaded === undefined || transport._tag === "Stopped") return undefined
      let audible: number
      if (context.state === "running") {
        const stamp = context.getOutputTimestamp()
        clock = observeOutput(clock, {
          contextTime: stamp.contextTime ?? 0,
          performanceTime: stamp.performanceTime ?? 0
        })
        audible =
          audibleContextTime(clock, performanceNow) ??
          estimatedAudibleContextTime(context.currentTime, context.outputLatency, context.baseLatency)
      } else {
        // Suspended: the song isn't moving, whatever the page's clock says.
        audible = estimatedAudibleContextTime(context.currentTime, context.outputLatency, context.baseLatency)
      }
      const seconds = heardSongSeconds(transport, audible, avOffsetMs)
      return seconds === undefined
        ? undefined
        : {
            trackId: loaded.trackId,
            videoId: loaded.videoId,
            seconds,
            durationSeconds: loaded.buffer.duration,
            playing: transport._tag === "Running"
          }
    },
    renderedAt: (contextTime) => {
      const loaded = track
      const seconds = loaded === undefined ? undefined : playingSongSecondsAt(transport, contextTime)
      return loaded === undefined || seconds === undefined
        ? undefined
        : { trackId: loaded.trackId, videoId: loaded.videoId, seconds }
    },
    graph: Option.some({ context, master, music })
  })
})

/** No Web Audio here: every track fails, and there's never a position. */
const makeUnavailable = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const pubsub = yield* PubSub.unbounded<EngineStatus>({ replay: 1 })
  let status: EngineStatus = { playback: { _tag: "Idle" }, suspended: false, avOffsetMs: yield* loadAvOffset(store) }
  const set = (next: EngineStatus) => {
    status = next
    PubSub.publishUnsafe(pubsub, status)
  }
  set(status)
  return AudioEngine.of({
    status: Effect.sync(() => status),
    changes: Stream.fromPubSub(pubsub),
    play: ({ trackId, videoId }) =>
      Effect.sync(() =>
        set({
          ...status,
          playback: { _tag: "Failed", trackId, videoId, reason: "This browser can't play audio" }
        })
      ),
    pause: Effect.void,
    resume: Effect.void,
    seek: () => Effect.void,
    stop: Effect.sync(() => set({ ...status, playback: { _tag: "Idle" } })),
    unlock: Effect.void,
    setAvOffset: (ms) =>
      Effect.suspend(() => {
        set({ ...status, avOffsetMs: clampAvOffset(ms) })
        return store.set(avOffsetKey, String(status.avOffsetMs)).pipe(Effect.ignore)
      }),
    positionAt: () => undefined,
    renderedAt: () => undefined,
    graph: Option.none()
  })
})
