import { Context, Effect, Layer } from "effect"

/**
 * Shared audio context and destination bus consumed by `MicInput`.
 *
 * Kept intentionally minimal so the TV `AudioEngine` (issue #8) can provide
 * its own `AudioContext` and master bus in one line via `AudioOutput.layerFrom`
 * without `MicInput` owning the app's `AudioContext`.
 */
export class AudioOutput extends Context.Service<
  AudioOutput,
  {
    readonly context: AudioContext
    readonly destination: AudioNode
  }
>()("karaoke/AudioOutput") {
  /**
   * Standalone `AudioContext` owned by whoever provides this layer.
   * Used by `/tv/mics` until the shared TV `AudioEngine` provides `AudioOutput`.
   */
  static readonly layerStandalone = Layer.effect(
    AudioOutput,
    Effect.acquireRelease(
      Effect.sync(() => {
        const AudioContextCtor = globalThis.AudioContext
        let context: AudioContext
        try {
          context = new AudioContextCtor({ latencyHint: 0, sampleRate: 48_000 })
        } catch {
          context = new AudioContextCtor({ latencyHint: 0 })
        }
        return AudioOutput.of({ context, destination: context.destination })
      }),
      ({ context }) => Effect.promise(() => context.close()).pipe(Effect.ignore)
    )
  )

  /** Adapts an externally owned `AudioContext` and output `AudioNode` (e.g. `AudioEngine`). */
  static readonly layerFrom = (context: AudioContext, destination: AudioNode) =>
    Layer.succeed(AudioOutput, AudioOutput.of({ context, destination }))
}
