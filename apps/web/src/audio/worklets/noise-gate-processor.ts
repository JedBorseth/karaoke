import { createNoiseGateState, defaultNoiseGateParams, type NoiseGateParams, processNoiseGateBlock } from "../dsp.ts"

// AudioWorkletGlobalScope bindings (module-scoped so they don't pollute DOM types).
declare const sampleRate: number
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

interface GateConfigMessage {
  readonly type: "config"
  readonly thresholdDb?: number
  readonly hysteresisDb?: number
  readonly attackMs?: number
  readonly holdMs?: number
  readonly releaseMs?: number
  readonly floorDb?: number
  readonly bypass?: boolean
}

/**
 * Zero-latency vocal noise gate AudioWorkletProcessor.
 * Default: -45 dBFS threshold, 5 ms attack, 60 ms hold, 150 ms release.
 */
class KaraokeNoiseGateProcessor extends AudioWorkletProcessor {
  private readonly state = createNoiseGateState()
  private params: NoiseGateParams = { ...defaultNoiseGateParams }

  constructor() {
    super()
    this.port.onmessage = (event: MessageEvent<GateConfigMessage>) => {
      const msg = event.data
      if (msg?.type !== "config") return
      this.params = {
        thresholdDb: msg.thresholdDb ?? this.params.thresholdDb,
        hysteresisDb: msg.hysteresisDb ?? this.params.hysteresisDb,
        attackMs: msg.attackMs ?? this.params.attackMs,
        holdMs: msg.holdMs ?? this.params.holdMs,
        releaseMs: msg.releaseMs ?? this.params.releaseMs,
        floorDb: msg.floorDb ?? this.params.floorDb,
        bypass: msg.bypass ?? this.params.bypass
      }
    }
  }

  override process(
    inputs: ReadonlyArray<ReadonlyArray<Float32Array>>,
    outputs: ReadonlyArray<ReadonlyArray<Float32Array>>
  ): boolean {
    const inputChannel = inputs[0]?.[0]
    const outputChannel = outputs[0]?.[0]
    if (outputChannel === undefined) return true

    if (inputChannel === undefined) {
      outputChannel.fill(0)
      return true
    }

    processNoiseGateBlock(inputChannel, outputChannel, this.state, this.params, sampleRate)
    return true
  }
}

registerProcessor("karaoke-noise-gate", KaraokeNoiseGateProcessor)
