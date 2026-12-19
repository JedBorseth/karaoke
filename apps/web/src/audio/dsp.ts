/**
 * Pure DSP helpers for the live vocal mic chain.
 *
 * Kept free of Web Audio / DOM APIs so every piece of math (room IR
 * generation, soft clipper transfer curve, noise gate envelope, level meter
 * readout) can be unit-tested directly in Node and shared with AudioWorklets.
 */

export const dbToLinear = (db: number): number => 10 ** (db / 20)

export const linearToDb = (linear: number, floorDb = -60): number =>
  linear <= 0 ? floorDb : Math.max(floorDb, 20 * Math.log10(linear))

export interface RoomIrOptions {
  readonly sampleRate: number
  /** Total impulse response duration in seconds. Default: 1.2 s. */
  readonly durationSec?: number
  /** RT60 decay time in seconds (time to drop 60 dB). Default: 1.1 s. */
  readonly decaySec?: number
  /** Pre-delay before the room reflections start, in seconds. Default: none. */
  readonly preDelaySec?: number
  /** One-pole low-pass damping frequency in Hz to keep reverb warm. Default: 5500 Hz. */
  readonly dampingHz?: number
  /** Deterministic PRNG seed. */
  readonly seed?: number
}

export interface StereoIr {
  readonly left: Float32Array<ArrayBuffer>
  readonly right: Float32Array<ArrayBuffer>
  readonly sampleRate: number
}

/** Mulberry32 deterministic PRNG returning values in [-1, 1). */
const makePrng = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    const u = ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    return u * 2 - 1
  }
}

interface EarlyReflection {
  readonly timeSec: number
  readonly leftGain: number
  readonly rightGain: number
}

/**
 * The first echoes, all within 15 ms. The singer hears their voice 20 ms or
 * more late already (mic to speakers through the browser), so a gap before
 * the room or echoes spread further out sound like lag, not like space.
 */
const earlyReflections: ReadonlyArray<EarlyReflection> = [
  { timeSec: 0.001, leftGain: 0.42, rightGain: 0.16 },
  { timeSec: 0.0037, leftGain: 0.14, rightGain: 0.36 },
  { timeSec: 0.0061, leftGain: 0.31, rightGain: 0.18 },
  { timeSec: 0.0089, leftGain: 0.15, rightGain: 0.28 },
  { timeSec: 0.0118, leftGain: 0.22, rightGain: 0.14 },
  { timeSec: 0.0147, leftGain: 0.12, rightGain: 0.19 }
]

/**
 * Generates a synthetic stereo room impulse response for Web Audio's
 * `ConvolverNode`: optional pre-delay, sparse stereo early reflections, and an
 * exponentially decaying low-pass damped diffuse tail.
 */
export const generateRoomIr = (options: RoomIrOptions): StereoIr => {
  const sampleRate = Math.max(8000, Math.round(options.sampleRate))
  const durationSec = Math.max(0.05, options.durationSec ?? 1.2)
  const decaySec = Math.max(0.05, options.decaySec ?? 1.1)
  const preDelaySec = Math.max(0, Math.min(durationSec * 0.5, options.preDelaySec ?? 0))
  const dampingHz = Math.max(200, Math.min(sampleRate * 0.45, options.dampingHz ?? 5500))
  const seed = options.seed ?? 0x6b617261

  const length = Math.max(1, Math.round(sampleRate * durationSec))
  const preDelaySamples = Math.min(length - 1, Math.round(sampleRate * preDelaySec))
  const fadeInSamples = Math.max(1, Math.round(sampleRate * 0.005))

  const left = new Float32Array(new ArrayBuffer(length * 4))
  const right = new Float32Array(new ArrayBuffer(length * 4))

  const nextLeft = makePrng(seed)
  const nextRight = makePrng((seed ^ 0x9e3779b9) >>> 0)

  // Drop 60 dB (factor of 10^-3) at t = decaySec.
  const decayRate = (Math.LN10 * 3) / decaySec
  const alpha = 1 - Math.exp((-2 * Math.PI * dampingHz) / sampleRate)

  let lpLeft = 0
  let lpRight = 0

  for (let i = preDelaySamples; i < length; i++) {
    const tailIndex = i - preDelaySamples
    const t = tailIndex / sampleRate
    const fadeIn = tailIndex < fadeInSamples ? tailIndex / fadeInSamples : 1
    const env = Math.exp(-decayRate * t) * fadeIn

    lpLeft += alpha * (nextLeft() - lpLeft)
    lpRight += alpha * (nextRight() - lpRight)

    left[i] = lpLeft * env
    right[i] = lpRight * env
  }

  for (const tap of earlyReflections) {
    const idx = preDelaySamples + Math.round(tap.timeSec * sampleRate)
    if (idx >= preDelaySamples && idx < length) {
      left[idx] = (left[idx] ?? 0) + tap.leftGain
      right[idx] = (right[idx] ?? 0) + tap.rightGain
    }
  }

  // Normalize total stereo RMS energy so wet volume behaves predictably across
  // sample rates and decay lengths, while keeping peaks strictly below 1.0.
  let energy = 0
  let peak = 0
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? 0
    const r = right[i] ?? 0
    energy += l * l + r * r
    const maxAbs = Math.max(Math.abs(l), Math.abs(r))
    if (maxAbs > peak) peak = maxAbs
  }

  if (energy > 0 && peak > 0) {
    const rmsScale = 1 / Math.sqrt(energy * 0.5)
    const peakCap = 0.95 / peak
    const scale = Math.min(rmsScale, peakCap)
    for (let i = 0; i < length; i++) {
      left[i] = (left[i] ?? 0) * scale
      right[i] = (right[i] ?? 0) * scale
    }
  }

  return { left, right, sampleRate }
}

/**
 * Generates a C1-continuous, odd-symmetric soft-clipping transfer curve for
 * `WaveShaperNode`. Transparent unity gain for `|x| <= threshold`, smoothly
 * saturating toward ±1 above the threshold with zero latency.
 */
export const makeSoftClipCurve = (length = 4096, threshold = 0.65): Float32Array<ArrayBuffer> => {
  const n = Math.max(3, length)
  const t = Math.max(0.1, Math.min(0.95, threshold))
  const headroom = 1 - t
  const curve = new Float32Array(new ArrayBuffer(n * 4))

  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1
    const ax = Math.abs(x)
    if (ax <= t) {
      curve[i] = x
    } else {
      const shaped = t + headroom * Math.tanh((ax - t) / headroom)
      curve[i] = x < 0 ? -shaped : shaped
    }
  }

  return curve
}

export interface NoiseGateParams {
  /** Threshold in dBFS where the gate opens. Default: -45 dBFS. */
  readonly thresholdDb: number
  /** Hysteresis in dB below threshold before closing. Default: 4 dB. */
  readonly hysteresisDb: number
  /** Fast attack time in milliseconds. Default: 5 ms. */
  readonly attackMs: number
  /** Hold time in milliseconds before release starts. Default: 60 ms. */
  readonly holdMs: number
  /** Release time in milliseconds. Default: 150 ms. */
  readonly releaseMs: number
  /** Floor attenuation in dB when closed. Default: -40 dB. */
  readonly floorDb: number
  /** Bypass gate (unity gain). */
  readonly bypass: boolean
}

export const defaultNoiseGateParams: NoiseGateParams = {
  thresholdDb: -45,
  hysteresisDb: 4,
  attackMs: 5,
  holdMs: 60,
  releaseMs: 150,
  floorDb: -40,
  bypass: false
}

export interface NoiseGateState {
  envelope: number
  gain: number
  isOpen: boolean
  holdRemaining: number
}

export const createNoiseGateState = (initialGain = dbToLinear(defaultNoiseGateParams.floorDb)): NoiseGateState => ({
  envelope: 0,
  gain: initialGain,
  isOpen: false,
  holdRemaining: 0
})

/**
 * Zero-allocation noise gate block processor. Shared between the AudioWorklet
 * processor and Node unit tests.
 */
export const processNoiseGateBlock = (
  input: Float32Array,
  output: Float32Array,
  state: NoiseGateState,
  params: NoiseGateParams,
  sampleRate: number
): void => {
  const len = Math.min(input.length, output.length)
  if (params.bypass) {
    for (let i = 0; i < len; i++) {
      output[i] = input[i] ?? 0
    }
    state.gain = 1
    state.isOpen = true
    return
  }

  const openThreshold = dbToLinear(params.thresholdDb)
  const closeThreshold = dbToLinear(params.thresholdDb - Math.max(0, params.hysteresisDb))
  const floorGain = dbToLinear(params.floorDb)

  const envAttackCoeff = 1 - Math.exp(-1 / Math.max(1, sampleRate * 0.0015))
  const envReleaseCoeff = 1 - Math.exp(-1 / Math.max(1, sampleRate * 0.015))
  const gainAttackCoeff = 1 - Math.exp(-1 / Math.max(1, (sampleRate * Math.max(0.5, params.attackMs)) / 1000))
  const gainReleaseCoeff = 1 - Math.exp(-1 / Math.max(1, (sampleRate * Math.max(5, params.releaseMs)) / 1000))
  const holdSamples = Math.round((sampleRate * Math.max(0, params.holdMs)) / 1000)

  let env = state.envelope
  let gain = state.gain
  let isOpen = state.isOpen
  let holdRemaining = state.holdRemaining

  for (let i = 0; i < len; i++) {
    const sample = input[i] ?? 0
    const absSample = Math.abs(sample)

    env += (absSample > env ? envAttackCoeff : envReleaseCoeff) * (absSample - env)

    if (isOpen) {
      if (env >= closeThreshold) {
        holdRemaining = holdSamples
      } else if (holdRemaining > 0) {
        holdRemaining -= 1
      } else {
        isOpen = false
      }
    } else if (env >= openThreshold) {
      isOpen = true
      holdRemaining = holdSamples
    }

    const targetGain = isOpen ? 1 : floorGain
    const coeff = targetGain > gain ? gainAttackCoeff : gainReleaseCoeff
    gain += coeff * (targetGain - gain)
    output[i] = sample * gain
  }

  state.envelope = env
  state.gain = gain
  state.isOpen = isOpen
  state.holdRemaining = holdRemaining
}

export interface MeterReading {
  readonly rms: number
  readonly peak: number
  /** RMS level in dBFS, clamped to [-60, 0]. */
  readonly db: number
  /** Normalized meter fill in [0, 1] mapped from [-60, 0] dBFS. */
  readonly level: number
  /** True when peak amplitude hits near full-scale (>= 0.98). */
  readonly clipping: boolean
}

export const silentMeterReading: MeterReading = {
  rms: 0,
  peak: 0,
  db: -60,
  level: 0,
  clipping: false
}

export const computeMeterReading = (samples: Float32Array): MeterReading => {
  if (samples.length === 0) return silentMeterReading
  let sumSq = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0
    sumSq += s * s
    const a = Math.abs(s)
    if (a > peak) peak = a
  }
  const rms = Math.sqrt(sumSq / samples.length)
  const db = linearToDb(rms, -60)
  const level = Math.max(0, Math.min(1, (db + 60) / 60))
  return {
    rms,
    peak,
    db,
    level,
    clipping: peak >= 0.98
  }
}
