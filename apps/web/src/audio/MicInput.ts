import { Context, Data, Effect, Layer, Schema } from "effect"
import { AudioOutput } from "./AudioOutput.ts"
import { computeMeterReading, generateRoomIr, type MeterReading, makeSoftClipCurve, silentMeterReading } from "./dsp.ts"
import {
  aggregateLatencyResults,
  classifyLatency,
  estimateLoopbackLatency,
  generateMls,
  type LatencyEstimate
} from "./latency.ts"
import type { InputMode, MicId, MicSettings } from "./MicSettings.ts"
import loopbackProbeWorkletUrl from "./worklets/loopback-probe-processor.ts?worker&url"
import noiseGateWorkletUrl from "./worklets/noise-gate-processor.ts?worker&url"

export const MicDevice = Schema.Struct({
  deviceId: Schema.String,
  label: Schema.String,
  groupId: Schema.String
})
export type MicDevice = typeof MicDevice.Type

export const AudioLatencyInfo = Schema.Struct({
  baseLatencyMs: Schema.NullOr(Schema.Number),
  outputLatencyMs: Schema.NullOr(Schema.Number),
  sampleRate: Schema.Number,
  contextState: Schema.String
})
export type AudioLatencyInfo = typeof AudioLatencyInfo.Type

export const LatencyTierSchema = Schema.Literals(["great", "borderline", "high"])

export const LatencyVerdictSchema = Schema.Struct({
  tier: LatencyTierSchema,
  headline: Schema.String,
  guidance: Schema.String
})

export const LoopbackTestResult = Schema.Struct({
  roundTripMs: Schema.Number,
  minMs: Schema.Number,
  maxMs: Schema.Number,
  jitterMs: Schema.Number,
  confidence: Schema.Number,
  validBursts: Schema.Number,
  totalBursts: Schema.Number,
  verdict: LatencyVerdictSchema,
  audioInfo: AudioLatencyInfo
})
export type LoopbackTestResult = typeof LoopbackTestResult.Type

export class MicError extends Data.TaggedError("MicError")<{ readonly message: string }> {}

/** Extra MediaTrackConstraints supported in recent Chromium, safely ignored elsewhere. */
type ExtendedAudioConstraints = MediaTrackConstraints & {
  voiceIsolation?: boolean
  latency?: ConstrainDouble
}

const workletsLoaded = new WeakMap<AudioContext, Promise<void>>()

const ensureWorkletsLoaded = (context: AudioContext): Promise<void> => {
  const existing = workletsLoaded.get(context)
  if (existing !== undefined) return existing

  const loading = (async () => {
    if (context.audioWorklet === undefined) {
      throw new Error("AudioWorklet is not available in this browser or context.")
    }
    await context.audioWorklet.addModule(noiseGateWorkletUrl)
    await context.audioWorklet.addModule(loopbackProbeWorkletUrl)
  })()

  workletsLoaded.set(context, loading)
  loading.catch(() => {
    // Allow retry if initial load failed transiently.
    workletsLoaded.delete(context)
  })
  return loading
}

const readAudioInfo = (context: AudioContext): AudioLatencyInfo => {
  const base =
    typeof context.baseLatency === "number" && Number.isFinite(context.baseLatency) ? context.baseLatency * 1000 : null
  const output =
    typeof context.outputLatency === "number" && Number.isFinite(context.outputLatency)
      ? context.outputLatency * 1000
      : null
  return {
    baseLatencyMs: base,
    outputLatencyMs: output,
    sampleRate: context.sampleRate,
    contextState: context.state
  }
}

const smoothParam = (param: AudioParam, value: number, context: AudioContext) => {
  const now = context.currentTime
  param.cancelScheduledValues(now)
  param.setTargetAtTime(value, now, 0.015)
}

const buildRawAudioConstraints = (
  deviceId: string,
  channelCount: 1 | 2,
  sampleRate: number
): ExtendedAudioConstraints => ({
  ...(deviceId !== "" ? { deviceId: { exact: deviceId } } : {}),
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  voiceIsolation: false,
  channelCount: channelCount === 2 ? { exact: 2 } : { ideal: 1 },
  sampleRate: { ideal: sampleRate },
  latency: { ideal: 0 }
})

const describeMediaError = (cause: unknown): string => {
  if (typeof globalThis.window !== "undefined" && !globalThis.isSecureContext) {
    return "Microphone access requires a secure origin (http://localhost, https://, or the TV kiosk flag)."
  }
  if (typeof navigator === "undefined" || navigator.mediaDevices === undefined) {
    return "Microphone APIs (navigator.mediaDevices) are unavailable on this origin. Use http://localhost or https://."
  }
  if (cause instanceof DOMException) {
    switch (cause.name) {
      case "NotAllowedError":
      case "PermissionDeniedError":
        return "Microphone permission was denied. Allow mic access in browser settings and retry."
      case "NotFoundError":
      case "DevicesNotFoundError":
        return "Selected microphone was not found. Reconnect it and click Detect microphones."
      case "NotReadableError":
      case "TrackStartError":
        return "Microphone is busy or could not be opened by the audio driver."
      case "OverconstrainedError":
        return "Selected microphone does not support the requested channel count or device constraint."
      default:
        return cause.message || cause.name
    }
  }
  if (cause instanceof Error) return cause.message
  return String(cause)
}

interface MicStrip {
  readonly hpf: BiquadFilterNode
  readonly pitchTap: GainNode
  readonly gain: GainNode
  readonly analyser: AnalyserNode
  readonly meterBuffer: Float32Array<ArrayBuffer>
  readonly gate: AudioWorkletNode | null
}

interface ActiveStreams {
  readonly key: string
  readonly streams: ReadonlyArray<MediaStream>
  readonly sourceNodes: ReadonlyArray<AudioNode>
  readonly hasMic1: boolean
  readonly hasMic2: boolean
}

const routingKey = (mode: InputMode, mic1DeviceId: string, mic2DeviceId: string): string =>
  `${mode}|${mic1DeviceId}|${mode === "stereo-interface" ? "" : mic2DeviceId}`

const stopActiveStreams = (active: ActiveStreams | null) => {
  if (active === null) return
  for (const node of active.sourceNodes) {
    try {
      node.disconnect()
    } catch {
      // Ignore already-disconnected nodes during teardown.
    }
  }
  for (const stream of active.streams) {
    for (const track of stream.getTracks()) {
      track.stop()
    }
  }
}

const createStrip = (
  context: AudioContext,
  drySum: GainNode,
  reverbSendSum: GainNode,
  workletsReady: boolean
): MicStrip => {
  // High-pass ~90 Hz removes handling rumble, stage thumps, and low-end feedback modes.
  const hpf = context.createBiquadFilter()
  hpf.type = "highpass"
  hpf.frequency.value = 90
  hpf.Q.value = Math.SQRT1_2

  // Post-HPF, pre-reverb dry tap for live pitch detection (scoring) and loopback testing.
  const pitchTap = context.createGain()
  pitchTap.gain.value = 1

  const gain = context.createGain()
  gain.gain.value = 0.85

  const analyser = context.createAnalyser()
  analyser.fftSize = 512
  analyser.smoothingTimeConstant = 0

  let gate: AudioWorkletNode | null = null
  if (workletsReady) {
    try {
      gate = new AudioWorkletNode(context, "karaoke-noise-gate", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1]
      })
    } catch {
      gate = null
    }
  }

  hpf.connect(pitchTap)
  hpf.connect(gain)
  gain.connect(analyser)

  if (gate !== null) {
    gain.connect(gate)
    gate.connect(drySum)
    gate.connect(reverbSendSum)
  } else {
    gain.connect(drySum)
    gain.connect(reverbSendSum)
  }

  return {
    hpf,
    pitchTap,
    gain,
    analyser,
    meterBuffer: new Float32Array(new ArrayBuffer(analyser.fftSize * 4)),
    gate
  }
}

const disconnectStrip = (strip: MicStrip) => {
  for (const node of [strip.hpf, strip.pitchTap, strip.gain, strip.analyser, strip.gate]) {
    if (node === null) continue
    try {
      node.disconnect()
    } catch {
      // Ignore already-disconnected nodes.
    }
  }
}

const runSingleLoopbackBurst = (
  worklet: AudioWorkletNode,
  probe: Float32Array<ArrayBuffer>,
  captureSamples: number,
  timeoutMs: number
): Promise<Float32Array> =>
  new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      worklet.port.onmessage = null
      reject(new Error("Timed out waiting for loopback audio capture."))
    }, timeoutMs)

    worklet.port.onmessage = (event: MessageEvent<{ readonly type?: string; readonly samples?: Float32Array }>) => {
      if (event.data?.type !== "captured" || !(event.data.samples instanceof Float32Array)) return
      globalThis.clearTimeout(timer)
      worklet.port.onmessage = null
      resolve(event.data.samples)
    }

    // Send a copy of the probe buffer so the original stays reusable across bursts.
    const probeCopy = new Float32Array(probe)
    worklet.port.postMessage({ type: "trigger", probe: probeCopy, captureSamples }, [probeCopy.buffer])
  })

/**
 * Live microphone capture, vocal DSP chain (HPF → gain → noise gate → dry/wet
 * room reverb → soft clipper, with zero DynamicsCompressorNode lookahead),
 * pre-reverb pitch tap, level metering, and loopback latency measurement.
 *
 * Depends on `AudioOutput` (`{ context, destination }`) so it never owns the
 * app's `AudioContext` and plugs straight into the TV `AudioEngine` (#8).
 */
export class MicInput extends Context.Service<
  MicInput,
  {
    readonly listDevices: (
      requestPermission: boolean
    ) => Effect.Effect<{ readonly devices: ReadonlyArray<MicDevice>; readonly audioInfo: AudioLatencyInfo }, MicError>
    readonly applySettings: (settings: MicSettings, monitoring: boolean) => Effect.Effect<AudioLatencyInfo, MicError>
    readonly stopInputs: Effect.Effect<void>
    /**
     * Opens the mics in `settings` without touching the mix (monitoring stays
     * as it is), for live scoring, and says which are live.
     */
    readonly openInputs: (settings: MicSettings) => Effect.Effect<ReadonlyArray<MicId>, MicError>
    /** Synchronous zero-allocation level read for 60fps rAF meter mounts. */
    readonly readLevel: (mic: MicId) => MeterReading
    /** Post-HPF, pre-reverb dry AudioNode tap per mic, for live pitch detection and scoring. */
    readonly getPitchTap: (mic: MicId) => AudioNode | null
    readonly getAudioInfo: () => AudioLatencyInfo
    readonly runLatencyTest: (
      settings: MicSettings,
      monitoring: boolean,
      mic?: MicId
    ) => Effect.Effect<LoopbackTestResult, MicError>
  }
>()("karaoke/MicInput") {
  /**
   * Browser implementation built on the injected `AudioOutput`.
   * Cleans up every MediaStreamTrack and AudioNode automatically when its scope closes.
   */
  static readonly layerBrowser = Layer.effect(
    MicInput,
    Effect.gen(function* () {
      const { context, destination } = yield* AudioOutput

      // Shared output bus: drySum + reverbWet -> masterMonitorGain -> softClipper -> destination.
      // Strictly NO DynamicsCompressorNode (Chromium adds 6 ms lookahead delay).
      const bus = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const drySum = context.createGain()
          drySum.gain.value = 1

          const reverbSendSum = context.createGain()
          reverbSendSum.gain.value = 1

          // Abbey Road reverb send EQ: keep reverb warm and clear without mud or feedback.
          const reverbHpf = context.createBiquadFilter()
          reverbHpf.type = "highpass"
          reverbHpf.frequency.value = 250
          reverbHpf.Q.value = Math.SQRT1_2

          const reverbLpf = context.createBiquadFilter()
          reverbLpf.type = "lowpass"
          reverbLpf.frequency.value = 6000
          reverbLpf.Q.value = Math.SQRT1_2

          const convolver = context.createConvolver()
          const ir = generateRoomIr({ sampleRate: context.sampleRate })
          const irBuffer = context.createBuffer(2, ir.left.length, ir.sampleRate)
          irBuffer.copyToChannel(ir.left, 0)
          irBuffer.copyToChannel(ir.right, 1)
          convolver.buffer = irBuffer

          const reverbWetGain = context.createGain()
          reverbWetGain.gain.value = 0.25

          // Starts muted (0) so monitoring defaults OFF until explicitly enabled.
          const masterMonitorGain = context.createGain()
          masterMonitorGain.gain.value = 0

          // Zero-latency soft clipper protects speakers without lookahead delay.
          const softClipper = context.createWaveShaper()
          softClipper.curve = makeSoftClipCurve()
          softClipper.oversample = "none"

          drySum.connect(masterMonitorGain)
          reverbSendSum.connect(reverbHpf)
          reverbHpf.connect(reverbLpf)
          reverbLpf.connect(convolver)
          convolver.connect(reverbWetGain)
          reverbWetGain.connect(masterMonitorGain)
          masterMonitorGain.connect(softClipper)
          softClipper.connect(destination)

          return {
            drySum,
            reverbSendSum,
            reverbHpf,
            reverbLpf,
            convolver,
            reverbWetGain,
            masterMonitorGain,
            softClipper
          }
        }),
        (nodes) =>
          Effect.sync(() => {
            for (const node of Object.values(nodes)) {
              try {
                node.disconnect()
              } catch {
                // Ignore already-disconnected nodes.
              }
            }
          })
      )

      const state = yield* Effect.acquireRelease(
        Effect.sync(() => ({
          workletsReady: false,
          strips: null as { readonly mic1: MicStrip; readonly mic2: MicStrip } | null,
          active: null as ActiveStreams | null,
          monitoring: false,
          masterVolume: 0.8
        })),
        (s) =>
          Effect.sync(() => {
            stopActiveStreams(s.active)
            s.active = null
            if (s.strips !== null) {
              disconnectStrip(s.strips.mic1)
              disconnectStrip(s.strips.mic2)
              s.strips = null
            }
          })
      )

      const ensureStrips = async (): Promise<{ readonly mic1: MicStrip; readonly mic2: MicStrip }> => {
        if (!state.workletsReady) {
          try {
            await ensureWorkletsLoaded(context)
            state.workletsReady = true
          } catch {
            // Fall back cleanly if AudioWorklet cannot load; loopback test still checks explicitly.
            state.workletsReady = false
          }
        }
        if (state.strips === null) {
          state.strips = {
            mic1: createStrip(context, bus.drySum, bus.reverbSendSum, state.workletsReady),
            mic2: createStrip(context, bus.drySum, bus.reverbSendSum, state.workletsReady)
          }
        }
        return state.strips
      }

      const openStreams = async (settings: MicSettings): Promise<void> => {
        if (typeof navigator === "undefined" || navigator.mediaDevices === undefined) {
          throw new Error(describeMediaError(undefined))
        }
        const strips = await ensureStrips()
        const key = routingKey(settings.inputMode, settings.mic1DeviceId, settings.mic2DeviceId)
        if (state.active !== null && state.active.key === key) {
          return
        }

        // Stop old tracks before requesting new streams so exclusive drivers release cleanly.
        stopActiveStreams(state.active)
        state.active = null

        const useStereoSplit =
          settings.inputMode === "stereo-interface" ||
          (settings.mic2DeviceId !== "" && settings.mic2DeviceId === settings.mic1DeviceId)

        if (useStereoSplit) {
          let stream: MediaStream
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: buildRawAudioConstraints(settings.mic1DeviceId, 2, context.sampleRate),
              video: false
            })
          } catch (error) {
            if (error instanceof DOMException && error.name === "OverconstrainedError") {
              // Retry with ideal: 2 so users with mono devices get a working mic 1 instead of hard failure.
              stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                  ...buildRawAudioConstraints(settings.mic1DeviceId, 1, context.sampleRate),
                  channelCount: { ideal: 2 }
                },
                video: false
              })
            } else {
              throw error
            }
          }

          const source = context.createMediaStreamSource(stream)
          const splitter = context.createChannelSplitter(2)
          source.connect(splitter)
          splitter.connect(strips.mic1.hpf, 0)
          splitter.connect(strips.mic2.hpf, 1)

          state.active = {
            key,
            streams: [stream],
            sourceNodes: [source, splitter],
            hasMic1: true,
            hasMic2: true
          }
          return
        }

        const streams: Array<MediaStream> = []
        const sourceNodes: Array<AudioNode> = []
        let hasMic2 = false

        try {
          const stream1 = await navigator.mediaDevices.getUserMedia({
            audio: buildRawAudioConstraints(settings.mic1DeviceId, 1, context.sampleRate),
            video: false
          })
          streams.push(stream1)
          const source1 = context.createMediaStreamSource(stream1)
          source1.connect(strips.mic1.hpf)
          sourceNodes.push(source1)

          if (settings.mic2DeviceId !== "") {
            const stream2 = await navigator.mediaDevices.getUserMedia({
              audio: buildRawAudioConstraints(settings.mic2DeviceId, 1, context.sampleRate),
              video: false
            })
            streams.push(stream2)
            const source2 = context.createMediaStreamSource(stream2)
            source2.connect(strips.mic2.hpf)
            sourceNodes.push(source2)
            hasMic2 = true
          }
        } catch (error) {
          // Clean up any partial stream opened before a second mic failed.
          for (const node of sourceNodes) {
            try {
              node.disconnect()
            } catch {
              // Ignore cleanup errors.
            }
          }
          for (const stream of streams) {
            for (const track of stream.getTracks()) {
              track.stop()
            }
          }
          throw error
        }

        state.active = {
          key,
          streams,
          sourceNodes,
          hasMic1: true,
          hasMic2
        }
      }

      const updateMixLevels = (settings: MicSettings, monitoring: boolean) => {
        state.monitoring = monitoring
        state.masterVolume = settings.masterVolume
        if (state.strips !== null) {
          smoothParam(state.strips.mic1.gain.gain, settings.mic1Volume, context)
          smoothParam(state.strips.mic2.gain.gain, settings.mic2Volume, context)
        }
        smoothParam(bus.reverbWetGain.gain, settings.reverbAmount, context)
        smoothParam(bus.masterMonitorGain.gain, monitoring ? settings.masterVolume : 0, context)
      }

      const listDevices = (requestPermission: boolean) =>
        Effect.tryPromise({
          try: async () => {
            if (typeof navigator === "undefined" || navigator.mediaDevices === undefined) {
              throw new Error(describeMediaError(undefined))
            }
            if (requestPermission) {
              const probe = await navigator.mediaDevices.getUserMedia({
                audio: {
                  echoCancellation: false,
                  noiseSuppression: false,
                  autoGainControl: false
                },
                video: false
              })
              for (const track of probe.getTracks()) {
                track.stop()
              }
            }
            const rawDevices = await navigator.mediaDevices.enumerateDevices()
            const audioInputs = rawDevices.filter((d) => d.kind === "audioinput")
            const devices: Array<MicDevice> = audioInputs.map((d, idx) => ({
              deviceId: d.deviceId,
              label: d.label.trim() !== "" ? d.label : `Microphone ${idx + 1}`,
              groupId: d.groupId
            }))
            return { devices, audioInfo: readAudioInfo(context) }
          },
          catch: (cause) => new MicError({ message: describeMediaError(cause) })
        })

      const applySettings = (settings: MicSettings, monitoring: boolean) =>
        Effect.tryPromise({
          try: async () => {
            if (context.state === "suspended") {
              await context.resume()
            }
            await openStreams(settings)
            updateMixLevels(settings, monitoring)
            return readAudioInfo(context)
          },
          catch: (cause) => new MicError({ message: describeMediaError(cause) })
        })

      const runLatencyTest = (settings: MicSettings, monitoring: boolean, mic: MicId = "mic1") =>
        Effect.acquireUseRelease(
          Effect.tryPromise({
            try: async () => {
              if (context.state === "suspended") {
                await context.resume()
              }
              await ensureWorkletsLoaded(context)
              state.workletsReady = true
              await openStreams(settings)
              updateMixLevels(settings, false)

              const tap = state.strips?.[mic].pitchTap
              if (tap === undefined) {
                throw new Error("Microphone input is not active.")
              }
              const worklet = new AudioWorkletNode(context, "karaoke-loopback-probe", {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [2]
              })
              tap.connect(worklet)
              worklet.connect(destination)
              return { tap, worklet }
            },
            catch: (cause) => new MicError({ message: describeMediaError(cause) })
          }),
          ({ worklet }) =>
            Effect.tryPromise({
              try: async () => {
                const probe = generateMls(10, 0.5)
                const captureSamples = Math.max(probe.length * 4, Math.round(context.sampleRate * 0.35))
                const totalBursts = 5
                const estimates: Array<LatencyEstimate> = []

                // Give the output path a moment to settle after muting monitoring.
                await new Promise((r) => globalThis.setTimeout(r, 80))

                for (let b = 0; b < totalBursts; b++) {
                  const captured = await runSingleLoopbackBurst(worklet, probe, captureSamples, 2000)
                  estimates.push(estimateLoopbackLatency(probe, captured, context.sampleRate))
                  if (b < totalBursts - 1) {
                    await new Promise((r) => globalThis.setTimeout(r, 120))
                  }
                }

                const summary = aggregateLatencyResults(estimates)
                if (!summary.ok) {
                  throw new Error(
                    summary.reason === "no-signal"
                      ? "No loopback signal detected. Hold a mic near the speakers or connect a loopback cable and try again."
                      : "Could not lock onto the test pulse (too much room noise or volume too low). Move the mic closer to the speaker and retry."
                  )
                }

                return {
                  roundTripMs: summary.roundTripMs,
                  minMs: summary.minMs,
                  maxMs: summary.maxMs,
                  jitterMs: summary.jitterMs,
                  confidence: summary.confidence,
                  validBursts: summary.validBursts,
                  totalBursts: summary.totalBursts,
                  verdict: classifyLatency(summary.roundTripMs),
                  audioInfo: readAudioInfo(context)
                }
              },
              catch: (cause) => new MicError({ message: describeMediaError(cause) })
            }),
          ({ tap, worklet }) =>
            Effect.sync(() => {
              worklet.port.onmessage = null
              try {
                tap.disconnect(worklet)
              } catch {
                // Ignore if already disconnected.
              }
              try {
                worklet.disconnect()
              } catch {
                // Ignore if already disconnected.
              }
              updateMixLevels(settings, monitoring)
            })
        )

      const liveMics = (): ReadonlyArray<MicId> => {
        const active = state.active
        if (active === null) return []
        return active.hasMic2 ? ["mic1", "mic2"] : active.hasMic1 ? ["mic1"] : []
      }

      const openInputs = (settings: MicSettings) =>
        Effect.tryPromise({
          try: async () => {
            await openStreams(settings)
            return liveMics()
          },
          catch: (cause) => new MicError({ message: describeMediaError(cause) })
        })

      return MicInput.of({
        listDevices,
        applySettings,
        openInputs,
        stopInputs: Effect.sync(() => {
          stopActiveStreams(state.active)
          state.active = null
          smoothParam(bus.masterMonitorGain.gain, 0, context)
          state.monitoring = false
        }),
        readLevel: (mic) => {
          if (state.strips === null || state.active === null) return silentMeterReading
          if (mic === "mic1" && !state.active.hasMic1) return silentMeterReading
          if (mic === "mic2" && !state.active.hasMic2) return silentMeterReading
          const strip = state.strips[mic]
          strip.analyser.getFloatTimeDomainData(strip.meterBuffer)
          return computeMeterReading(strip.meterBuffer)
        },
        getPitchTap: (mic) => state.strips?.[mic].pitchTap ?? null,
        getAudioInfo: () => readAudioInfo(context),
        runLatencyTest
      })
    })
  )

  /** Stub for environments with no Web Audio API (e.g. headless Node tests or very old browsers). */
  static readonly layerUnavailable = Layer.succeed(
    MicInput,
    MicInput.of({
      listDevices: () => Effect.fail(new MicError({ message: "Microphone audio is unavailable in this browser." })),
      applySettings: () => Effect.fail(new MicError({ message: "Microphone audio is unavailable in this browser." })),
      stopInputs: Effect.void,
      openInputs: () => Effect.fail(new MicError({ message: "Microphone audio is unavailable in this browser." })),
      readLevel: () => silentMeterReading,
      getPitchTap: () => null,
      getAudioInfo: () => ({
        baseLatencyMs: null,
        outputLatencyMs: null,
        sampleRate: 0,
        contextState: "unavailable"
      }),
      runLatencyTest: () => Effect.fail(new MicError({ message: "Microphone audio is unavailable in this browser." }))
    })
  )

  /** Pure test double for headless Vitest suites in Node (no Web Audio / DOM required). */
  static readonly layerTest = (options?: {
    readonly devices?: ReadonlyArray<MicDevice>
    readonly audioInfo?: AudioLatencyInfo
    readonly roundTripMs?: number
    readonly failApply?: string
    readonly failLatency?: string
  }) =>
    Layer.sync(MicInput, () => {
      const audioInfo: AudioLatencyInfo = options?.audioInfo ?? {
        baseLatencyMs: 2.67,
        outputLatencyMs: 10.67,
        sampleRate: 48_000,
        contextState: "running"
      }
      const devices: ReadonlyArray<MicDevice> = options?.devices ?? [
        { deviceId: "usb-interface", label: "USB Audio Interface (2-ch)", groupId: "g1" },
        { deviceId: "usb-mic-2", label: "USB Dynamic Mic 2", groupId: "g2" }
      ]
      const roundTripMs = options?.roundTripMs ?? 14.5
      return MicInput.of({
        listDevices: () => Effect.succeed({ devices, audioInfo }),
        applySettings: () =>
          options?.failApply !== undefined
            ? Effect.fail(new MicError({ message: options.failApply }))
            : Effect.succeed(audioInfo),
        stopInputs: Effect.void,
        openInputs: () =>
          options?.failApply !== undefined
            ? Effect.fail(new MicError({ message: options.failApply }))
            : Effect.succeed(["mic1"]),
        readLevel: () => silentMeterReading,
        getPitchTap: () => null,
        getAudioInfo: () => audioInfo,
        runLatencyTest: () =>
          options?.failLatency !== undefined
            ? Effect.fail(new MicError({ message: options.failLatency }))
            : Effect.succeed({
                roundTripMs,
                minMs: roundTripMs - 0.5,
                maxMs: roundTripMs + 0.5,
                jitterMs: 1.0,
                confidence: 0.91,
                validBursts: 5,
                totalBursts: 5,
                verdict: classifyLatency(roundTripMs),
                audioInfo
              })
      })
    })
}
