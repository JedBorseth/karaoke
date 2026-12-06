/**
 * Pure loopback latency estimation using Maximum Length Sequence (MLS)
 * cross-correlation.
 *
 * Emits a deterministic bipolar MLS burst through the audio output, records
 * the mic input over the same render-quantum timeline, and computes the
 * zero-mean normalized cross-correlation to recover the exact round-trip lag
 * even in the presence of room noise, DC offset, or inverted speaker/mic
 * polarity.
 */

const lfsrTaps: Readonly<Record<number, ReadonlyArray<number>>> = {
  5: [5, 2],
  6: [6, 1],
  7: [7, 1],
  8: [8, 6, 5, 4],
  9: [9, 4],
  10: [10, 3],
  11: [11, 2],
  12: [12, 6, 4, 1]
}

/**
 * Generates a deterministic bipolar Maximum Length Sequence of length
 * `2^order - 1` with sample values in `{-amplitude, +amplitude}`.
 * Default: order 10 (1023 samples ≈ 21.3 ms at 48 kHz).
 */
export const generateMls = (order = 10, amplitude = 0.5): Float32Array<ArrayBuffer> => {
  const taps = lfsrTaps[order]
  if (taps === undefined) {
    throw new RangeError(`Unsupported MLS order ${order}; expected 5..12`)
  }
  const length = (1 << order) - 1
  const out = new Float32Array(new ArrayBuffer(length * 4))
  let reg = (1 << order) - 1

  for (let i = 0; i < length; i++) {
    const bit = reg & 1
    out[i] = bit === 1 ? amplitude : -amplitude

    let feedback = 0
    for (const tap of taps) {
      feedback ^= (reg >>> (order - tap)) & 1
    }
    reg = (reg >>> 1) | (feedback << (order - 1))
  }

  return out
}

export interface EstimateLatencyOptions {
  readonly minLagSamples?: number
  readonly maxLagSamples?: number
  /** Minimum absolute normalized correlation [0, 1] to accept a peak. Default: 0.25. */
  readonly minConfidence?: number
  /** Minimum ratio of peak correlation to noise-floor RMS. Default: 3.5. */
  readonly minPeakToFloor?: number
  /** Minimum recorded signal RMS below which the input is treated as silent. Default: 1e-4. */
  readonly minSignalRms?: number
}

export type LatencyEstimate =
  | {
      readonly ok: true
      readonly lagSamples: number
      readonly roundTripMs: number
      readonly confidence: number
      readonly peakToFloor: number
    }
  | {
      readonly ok: false
      readonly reason: "signal-too-short" | "no-signal" | "low-confidence"
      readonly confidence: number
      readonly peakToFloor: number
    }

/**
 * Estimates round-trip latency in samples and milliseconds by computing the
 * zero-mean normalized cross-correlation `|R[lag]|` between `probe` and
 * `recorded`. Taking `|R[lag]|` makes detection invariant to 180-degree
 * polarity inversions in acoustic or analog paths.
 */
export const estimateLoopbackLatency = (
  probe: Float32Array,
  recorded: Float32Array,
  sampleRate: number,
  options: EstimateLatencyOptions = {}
): LatencyEstimate => {
  const probeLen = probe.length
  const recLen = recorded.length
  if (probeLen === 0 || recLen < probeLen || sampleRate <= 0) {
    return { ok: false, reason: "signal-too-short", confidence: 0, peakToFloor: 0 }
  }

  const maxAllowedLag = recLen - probeLen
  const minLag = Math.max(0, Math.min(maxAllowedLag, options.minLagSamples ?? 0))
  const maxLag = Math.max(minLag, Math.min(maxAllowedLag, options.maxLagSamples ?? maxAllowedLag))
  const minConfidence = options.minConfidence ?? 0.25
  const minPeakToFloor = options.minPeakToFloor ?? 3.5
  const minSignalRms = options.minSignalRms ?? 1e-4

  // Mean-center the probe so DC offsets in the mic preamp don't skew correlation.
  let probeSum = 0
  for (let i = 0; i < probeLen; i++) {
    probeSum += probe[i] ?? 0
  }
  const probeMean = probeSum / probeLen
  const centeredProbe = new Float64Array(probeLen)
  let probeEnergy = 0
  for (let i = 0; i < probeLen; i++) {
    const v = (probe[i] ?? 0) - probeMean
    centeredProbe[i] = v
    probeEnergy += v * v
  }
  if (probeEnergy <= 1e-12) {
    return { ok: false, reason: "no-signal", confidence: 0, peakToFloor: 0 }
  }

  // Prefix sums of recorded signal and squared signal give O(1) window variance.
  const prefixSum = new Float64Array(recLen + 1)
  const prefixSq = new Float64Array(recLen + 1)
  for (let i = 0; i < recLen; i++) {
    const s = recorded[i] ?? 0
    prefixSum[i + 1] = (prefixSum[i] ?? 0) + s
    prefixSq[i + 1] = (prefixSq[i] ?? 0) + s * s
  }

  const totalRms = Math.sqrt((prefixSq[recLen] ?? 0) / recLen)
  if (totalRms < minSignalRms) {
    return { ok: false, reason: "no-signal", confidence: 0, peakToFloor: 0 }
  }

  const numLags = maxLag - minLag + 1
  const correlations = new Float64Array(numLags)
  let bestIdx = 0
  let bestCorr = 0

  for (let idx = 0; idx < numLags; idx++) {
    const lag = minLag + idx
    const winSum = (prefixSum[lag + probeLen] ?? 0) - (prefixSum[lag] ?? 0)
    const winSq = (prefixSq[lag + probeLen] ?? 0) - (prefixSq[lag] ?? 0)
    const winVar = winSq - (winSum * winSum) / probeLen
    if (winVar <= 1e-12) {
      correlations[idx] = 0
      continue
    }

    let dot = 0
    for (let i = 0; i < probeLen; i++) {
      dot += (centeredProbe[i] ?? 0) * (recorded[lag + i] ?? 0)
    }

    const corr = Math.abs(dot) / Math.sqrt(probeEnergy * winVar)
    correlations[idx] = corr
    if (corr > bestCorr) {
      bestCorr = corr
      bestIdx = idx
    }
  }

  // Compute noise floor RMS away from the main peak (±4 samples).
  let floorSqSum = 0
  let floorCount = 0
  for (let idx = 0; idx < numLags; idx++) {
    if (Math.abs(idx - bestIdx) <= 4) continue
    const c = correlations[idx] ?? 0
    floorSqSum += c * c
    floorCount += 1
  }
  const floorRms = floorCount > 0 ? Math.sqrt(floorSqSum / floorCount) : 0
  const peakToFloor = floorRms > 1e-9 ? bestCorr / floorRms : bestCorr > 0 ? Number.POSITIVE_INFINITY : 0

  if (bestCorr < minConfidence || peakToFloor < minPeakToFloor) {
    return {
      ok: false,
      reason: "low-confidence",
      confidence: bestCorr,
      peakToFloor: Number.isFinite(peakToFloor) ? peakToFloor : 0
    }
  }

  // Parabolic sub-sample peak interpolation when neighbors exist.
  let subOffset = 0
  if (bestIdx > 0 && bestIdx < numLags - 1) {
    const left = correlations[bestIdx - 1] ?? 0
    const center = correlations[bestIdx] ?? 0
    const right = correlations[bestIdx + 1] ?? 0
    const denom = left - 2 * center + right
    if (Math.abs(denom) > 1e-12) {
      subOffset = Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom))
    }
  }

  const lagSamples = Math.max(0, minLag + bestIdx + subOffset)
  return {
    ok: true,
    lagSamples,
    roundTripMs: (lagSamples / sampleRate) * 1000,
    confidence: Math.min(1, bestCorr),
    peakToFloor: Number.isFinite(peakToFloor) ? peakToFloor : 999
  }
}

export type AggregatedLatency =
  | {
      readonly ok: true
      readonly roundTripMs: number
      readonly minMs: number
      readonly maxMs: number
      readonly jitterMs: number
      readonly confidence: number
      readonly validBursts: number
      readonly totalBursts: number
    }
  | {
      readonly ok: false
      readonly reason: "no-signal" | "low-confidence"
      readonly validBursts: number
      readonly totalBursts: number
    }

const median = (sorted: ReadonlyArray<number>): number => {
  const n = sorted.length
  if (n === 0) return 0
  const mid = Math.floor(n / 2)
  if (n % 2 === 1) return sorted[mid] ?? 0
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

/**
 * Combines multiple loopback bursts by taking the median round-trip time and
 * rejecting runs with too few valid detections.
 */
export const aggregateLatencyResults = (estimates: ReadonlyArray<LatencyEstimate>): AggregatedLatency => {
  const totalBursts = estimates.length
  const valid = estimates.filter((e): e is Extract<LatencyEstimate, { readonly ok: true }> => e.ok)
  const required = totalBursts <= 1 ? 1 : 2

  if (valid.length < required) {
    const sawSignal = estimates.some((e) => e.ok || e.reason === "low-confidence")
    return {
      ok: false,
      reason: sawSignal ? "low-confidence" : "no-signal",
      validBursts: valid.length,
      totalBursts
    }
  }

  const times = valid.map((v) => v.roundTripMs).sort((a, b) => a - b)
  const confidences = valid.map((v) => v.confidence).sort((a, b) => a - b)
  const minMs = times[0] ?? 0
  const maxMs = times[times.length - 1] ?? 0

  return {
    ok: true,
    roundTripMs: median(times),
    minMs,
    maxMs,
    jitterMs: maxMs - minMs,
    confidence: median(confidences),
    validBursts: valid.length,
    totalBursts
  }
}

export type LatencyTier = "great" | "borderline" | "high"

export interface LatencyVerdict {
  readonly tier: LatencyTier
  readonly headline: string
  readonly guidance: string
}

export const classifyLatency = (roundTripMs: number): LatencyVerdict => {
  if (roundTripMs <= 20) {
    return {
      tier: "great",
      headline: "Great for live monitoring (≤ 20 ms)",
      guidance: "Browser vocal monitoring feels tight at this round-trip latency."
    }
  }
  if (roundTripMs <= 35) {
    return {
      tier: "borderline",
      headline: "Borderline (> 20 ms)",
      guidance:
        "Usable on room speakers, noticeable on headphones. Tune PipeWire quantum or use the PipeWire filter-chain fallback in issue #9."
    }
  }
  return {
    tier: "high",
    headline: "Too high for browser monitoring (> 35 ms)",
    guidance:
      "Avoid TV HDMI speakers (use analog line-out or a USB DAC) or switch to the PipeWire filter-chain fallback in issue #9."
  }
}
