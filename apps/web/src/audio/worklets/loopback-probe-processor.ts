// AudioWorkletGlobalScope bindings (module-scoped so they don't pollute DOM types).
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

interface TriggerMessage {
  readonly type: "trigger"
  readonly probe: Float32Array
  readonly captureSamples: number
}

/**
 * Sample-accurate loopback probe AudioWorkletProcessor.
 *
 * When triggered, emits the MLS probe on output[0] and simultaneously captures
 * input[0][0] starting on the exact same 128-sample render quantum, then posts
 * the captured buffer back to the main thread for cross-correlation.
 */
class KaraokeLoopbackProbeProcessor extends AudioWorkletProcessor {
  private probe: Float32Array | null = null
  private emitIndex = 0
  private capture: Float32Array | null = null
  private captureIndex = 0

  constructor() {
    super()
    this.port.onmessage = (event: MessageEvent<TriggerMessage>) => {
      const msg = event.data
      if (msg?.type !== "trigger") return
      this.probe = msg.probe
      this.emitIndex = 0
      this.capture = new Float32Array(Math.max(msg.probe.length, msg.captureSamples))
      this.captureIndex = 0
    }
  }

  override process(
    inputs: ReadonlyArray<ReadonlyArray<Float32Array>>,
    outputs: ReadonlyArray<ReadonlyArray<Float32Array>>
  ): boolean {
    const outChannels = outputs[0]
    const inChannel = inputs[0]?.[0]

    // Emit probe samples (or silence when idle) across all output channels.
    if (outChannels !== undefined && outChannels.length > 0) {
      const frames = outChannels[0]?.length ?? 0
      const probe = this.probe
      if (probe !== null && this.emitIndex < probe.length) {
        const start = this.emitIndex
        for (let ch = 0; ch < outChannels.length; ch++) {
          const out = outChannels[ch]
          if (out === undefined) continue
          for (let i = 0; i < frames; i++) {
            const pIdx = start + i
            out[i] = pIdx < probe.length ? (probe[pIdx] ?? 0) : 0
          }
        }
        this.emitIndex = start + frames
      } else {
        for (let ch = 0; ch < outChannels.length; ch++) {
          outChannels[ch]?.fill(0)
        }
      }
    }

    // Record input samples from the same render quantum.
    const capture = this.capture
    if (capture !== null) {
      const frames = inChannel?.length ?? outChannels?.[0]?.length ?? 128
      const remaining = capture.length - this.captureIndex
      const toCopy = Math.min(frames, remaining)

      if (inChannel !== undefined) {
        for (let i = 0; i < toCopy; i++) {
          capture[this.captureIndex + i] = inChannel[i] ?? 0
        }
      } else {
        for (let i = 0; i < toCopy; i++) {
          capture[this.captureIndex + i] = 0
        }
      }

      this.captureIndex += toCopy
      if (this.captureIndex >= capture.length) {
        const finished = capture
        this.capture = null
        this.probe = null
        this.captureIndex = 0
        this.emitIndex = 0
        this.port.postMessage({ type: "captured", samples: finished }, [finished.buffer])
      }
    }

    return true
  }
}

registerProcessor("karaoke-loopback-probe", KaraokeLoopbackProbeProcessor)

export {}
