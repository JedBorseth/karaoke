import { FRAME_LENGTH, makePitchFollower } from "../pitchFollower.ts"

// AudioWorkletGlobalScope bindings (module-scoped so they don't pollute DOM types).
declare const sampleRate: number
declare const currentTime: number
declare class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor(options?: AudioWorkletNodeOptions)
  process(
    inputs: ReadonlyArray<ReadonlyArray<Float32Array>>,
    outputs: ReadonlyArray<ReadonlyArray<Float32Array>>,
    parameters: Readonly<Record<string, Float32Array>>
  ): boolean
}
declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor
): void

/**
 * Follows one mic's pitch for live scoring, tapped after the mic's high-pass
 * filter and before its reverb. About thirty times a second it posts a pitch
 * frame (see `pitchFollower.ts`): one `Float64Array` reused for every post,
 * which `postMessage` copies, so `process()` allocates nothing.
 */
class KaraokePitchProcessor extends AudioWorkletProcessor {
  private readonly follower = makePitchFollower(sampleRate)
  private readonly frame = new Float64Array(FRAME_LENGTH)

  override process(inputs: ReadonlyArray<ReadonlyArray<Float32Array>>): boolean {
    const input = inputs[0]?.[0]
    // No input connected (yet): nothing to follow, but stay alive.
    if (input === undefined) return true
    // `currentTime` is the block's first sample; the frame is stamped by its last.
    if (this.follower.push(input, currentTime + input.length / sampleRate, this.frame)) {
      this.port.postMessage(this.frame)
    }
    return true
  }
}

registerProcessor("karaoke-pitch", KaraokePitchProcessor)
