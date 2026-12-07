import type { Chart, PartScore, QueueEntryId } from "@karaoke/api"
import { Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { KeyValueStore } from "effect/persistence"
import { MicInput } from "../../audio/MicInput.ts"
import { MicId, storedMicLatency, storedMicSettings } from "../../audio/MicSettings.ts"
import { FRAME_LENGTH, FRAME_MIDI, FRAME_TIME } from "../../audio/pitchFollower.ts"
import pitchWorkletUrl from "../../audio/worklets/pitch-processor.ts?worker&url"
import { AudioEngine } from "../audio/AudioEngine.ts"
import { trackIdOf } from "../StagePlayback.ts"
import { micDelaySeconds, TakeScoring } from "./takeScoring.ts"

/*
 * Live scoring on the TV. Each mic's post-high-pass, pre-reverb tap
 * (`MicInput.getPitchTap`) feeds a pitch AudioWorklet (`pitch-processor.ts`),
 * which posts a pitch frame about thirty times a second. Each frame is placed
 * on the song by the AudioContext clock (`AudioEngine.renderedAt`, less the
 * mic round trip) and scored on the spot, so scoring never waits for a
 * screen refresh; the stage only reads the take (`current`) to draw it.
 *
 * The mics open for scoring whether or not live monitoring is on: opening
 * them never touches the mix. A TV with no mic (or none allowed) still
 * scores nothing and says so, and the song plays on.
 */

/** Whether the TV can hear anyone sing this take. */
export const MicCheck = Schema.TaggedUnion({
  Listening: { mics: Schema.Array(MicId) },
  NoMic: { reason: Schema.String }
})
export type MicCheck = typeof MicCheck.Type

const listening = (mics: ReadonlyArray<MicId>): MicCheck => ({ _tag: "Listening", mics })
const noMic = (reason: string): MicCheck => ({ _tag: "NoMic", reason })

/** A take to score: the stage's entry and take, and the melody it is sung against (in the key it plays in). */
export interface TakeToScore {
  readonly entryId: QueueEntryId
  readonly take: number
  readonly chart: Chart
}

export class LiveScoring extends Context.Service<
  LiveScoring,
  {
    /**
     * Starts scoring a take on every mic that opens, and says which did.
     * Asking again for the take being scored, in the same key, keeps its scores.
     */
    readonly begin: (take: TakeToScore) => Effect.Effect<MicCheck>
    /** The take being scored, for the stage to draw. Synchronous, for frame loops. */
    readonly current: () => TakeScoring | undefined
    /**
     * Stops scoring the take and answers the parts of it that were sung, once:
     * empty when nobody sang, or when it is not the take being scored.
     */
    readonly finish: (entryId: QueueEntryId, take: number) => Effect.Effect<ReadonlyArray<PartScore>>
  }
>()("karaoke/LiveScoring") {
  /** Needs `MicInput`, `AudioEngine` and `KeyValueStore` (mic settings and the measured latency). */
  static readonly layer = Layer.effect(
    LiveScoring,
    Effect.gen(function* () {
      const micInput = yield* MicInput
      const engine = yield* AudioEngine
      const store = yield* KeyValueStore.KeyValueStore
      const context = Option.map(engine.graph, (graph) => graph.context)

      let current: TakeScoring | undefined
      let currentKeyShift = 0
      let measuredRoundTripMs: number | null = null
      let avOffsetMs = 0
      yield* engine.changes.pipe(
        Stream.runForEach((status) =>
          Effect.sync(() => {
            avOffsetMs = status.avOffsetMs
          })
        ),
        Effect.forkScoped
      )

      const delaySeconds = () =>
        micDelaySeconds({
          measuredRoundTripMs,
          outputLatency: Option.match(context, { onNone: () => 0, onSome: (c) => c.outputLatency }),
          baseLatency: Option.match(context, { onNone: () => 0, onSome: (c) => c.baseLatency }),
          avOffsetMs
        })

      const hearFrame = (mic: MicId) => (event: MessageEvent<unknown>) => {
        const frame = event.data
        const take = current
        if (take === undefined || !(frame instanceof Float64Array) || frame.length < FRAME_LENGTH) return
        const rendered = engine.renderedAt((frame[FRAME_TIME] ?? Number.NaN) - delaySeconds())
        if (rendered === undefined || rendered.trackId !== take.key) return
        take.hear(mic, rendered.seconds, frame[FRAME_MIDI] ?? Number.NaN)
      }

      // One pitch worklet per mic tap, kept for as long as the TV page is up.
      const followers = new Map<MicId, { readonly tap: AudioNode; readonly node: AudioWorkletNode }>()
      const modules = new WeakMap<BaseAudioContext, Promise<void>>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const { tap, node } of followers.values()) {
            node.port.onmessage = null
            try {
              tap.disconnect(node)
            } catch {
              // Already disconnected.
            }
          }
          followers.clear()
        })
      )

      const loadModule = (audio: BaseAudioContext): Promise<void> => {
        const loaded = modules.get(audio)
        if (loaded !== undefined) return loaded
        const loading = audio.audioWorklet.addModule(pitchWorkletUrl)
        modules.set(audio, loading)
        loading.catch(() => modules.delete(audio))
        return loading
      }

      const follow = (mic: MicId) =>
        Effect.tryPromise(async () => {
          const tap = micInput.getPitchTap(mic)
          if (tap === null) throw new Error(`${mic} has no input`)
          if (followers.get(mic)?.tap === tap) return mic
          await loadModule(tap.context)
          const node = new AudioWorkletNode(tap.context, "karaoke-pitch", { numberOfInputs: 1, numberOfOutputs: 0 })
          node.port.onmessage = hearFrame(mic)
          tap.connect(node)
          followers.set(mic, { tap, node })
          return mic
        }).pipe(
          Effect.tapError((error) => Effect.logWarning(`Scoring can't follow ${mic}`, error)),
          Effect.option
        )

      const openMics = Effect.gen(function* () {
        const settings = yield* storedMicSettings
        const opened = yield* micInput.openInputs(settings).pipe(Effect.result)
        if (opened._tag === "Failure") return noMic(opened.failure.message)
        const following = yield* Effect.forEach(opened.success, follow)
        const mics = following.flatMap((mic) => (Option.isSome(mic) ? [mic.value] : []))
        return mics.length > 0 ? listening(mics) : noMic("No microphone is connected.")
      }).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))

      return LiveScoring.of({
        begin: ({ entryId, take, chart }) =>
          Effect.gen(function* () {
            measuredRoundTripMs = yield* storedMicLatency.pipe(
              Effect.provideService(KeyValueStore.KeyValueStore, store)
            )
            const check = yield* openMics
            const key = trackIdOf(entryId, take)
            const mics = check._tag === "Listening" ? check.mics : []
            // The same take keeps its scores, unless its key moved (the asked-for key wasn't there).
            if (current?.key === key && currentKeyShift === chart.keyShift) current.listenTo(mics)
            else current = new TakeScoring(key, chart, mics)
            currentKeyShift = chart.keyShift
            return check
          }),
        current: () => current,
        finish: (entryId, take) =>
          Effect.sync(() => {
            const scoring = current
            if (scoring === undefined || scoring.key !== trackIdOf(entryId, take)) return []
            current = undefined
            return scoring.summary()
          })
      })
    })
  )
}
