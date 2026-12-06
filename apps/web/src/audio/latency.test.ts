import { assert, describe, it } from "@effect/vitest"
import {
  aggregateLatencyResults,
  classifyLatency,
  estimateLoopbackLatency,
  generateMls,
  type LatencyEstimate
} from "./latency.ts"

/** Simple deterministic PRNG for repeatable synthetic noise tests. */
const makeNoise = (seed: number) => {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (((t ^ (t >>> 14)) >>> 0) / 0x100000000) * 2 - 1
  }
}

const synthesizeLoopback = (options: {
  readonly probe: Float32Array
  readonly delaySamples: number
  readonly totalSamples: number
  readonly gain?: number
  readonly dcOffset?: number
  readonly noiseAmp?: number
  readonly seed?: number
}): Float32Array => {
  const { probe, delaySamples, totalSamples } = options
  const gain = options.gain ?? 0.6
  const dcOffset = options.dcOffset ?? 0
  const noiseAmp = options.noiseAmp ?? 0
  const nextNoise = makeNoise(options.seed ?? 7)

  const recorded = new Float32Array(totalSamples)
  for (let i = 0; i < totalSamples; i++) {
    recorded[i] = dcOffset + (noiseAmp > 0 ? nextNoise() * noiseAmp : 0)
  }
  for (let i = 0; i < probe.length; i++) {
    const idx = delaySamples + i
    if (idx >= 0 && idx < totalSamples) {
      recorded[idx] = (recorded[idx] ?? 0) + (probe[i] ?? 0) * gain
    }
  }
  return recorded
}

describe("generateMls", () => {
  it("generates a balanced maximal-length bipolar sequence with impulse-like autocorrelation", () => {
    const mls = generateMls(10, 0.5)
    assert.strictEqual(mls.length, 1023)

    let positives = 0
    let negatives = 0
    for (let i = 0; i < mls.length; i++) {
      const v = mls[i] ?? 0
      assert.isTrue(v === 0.5 || v === -0.5)
      if (v > 0) positives++
      else negatives++
    }
    // Classic MLS balance property: counts differ by exactly 1.
    assert.strictEqual(Math.abs(positives - negatives), 1)

    // Circular autocorrelation at lag 0 is +1.0 and at lag 17 is -1/1023.
    let zeroLag = 0
    let shiftedLag = 0
    for (let i = 0; i < mls.length; i++) {
      zeroLag += (mls[i] ?? 0) * (mls[i] ?? 0)
      shiftedLag += (mls[i] ?? 0) * (mls[(i + 17) % mls.length] ?? 0)
    }
    assert.closeTo(shiftedLag / zeroLag, -1 / 1023, 1e-6)
  })

  it("throws for unsupported orders", () => {
    assert.throws(() => generateMls(3))
    assert.throws(() => generateMls(16))
  })
})

describe("estimateLoopbackLatency", () => {
  const sampleRate = 48_000
  const probe = generateMls(9, 0.5) // 511 samples (~10.6 ms)

  it("recovers exact round-trip latency for synthetic delayed signals", () => {
    for (const expectedMs of [0, 8.5, 16.0, 27.5]) {
      const delaySamples = Math.round((expectedMs / 1000) * sampleRate)
      const recorded = synthesizeLoopback({
        probe,
        delaySamples,
        totalSamples: 4096
      })

      const result = estimateLoopbackLatency(probe, recorded, sampleRate)
      assert.isTrue(result.ok, `expected ok for ${expectedMs} ms`)
      if (result.ok) {
        assert.closeTo(result.lagSamples, delaySamples, 0.1)
        assert.closeTo(result.roundTripMs, (delaySamples / sampleRate) * 1000, 0.05)
        assert.isAbove(result.confidence, 0.99)
      }
    }
  })

  it("recovers exact delay despite 180-degree polarity inversion, attenuation, and DC offset", () => {
    const delaySamples = 960 // 20.0 ms at 48 kHz
    const recorded = synthesizeLoopback({
      probe,
      delaySamples,
      totalSamples: 4096,
      gain: -0.15, // Inverted polarity + quiet mic
      dcOffset: 0.25
    })

    const result = estimateLoopbackLatency(probe, recorded, sampleRate)
    assert.isTrue(result.ok)
    if (result.ok) {
      assert.closeTo(result.roundTripMs, 20.0, 0.05)
      assert.isAbove(result.confidence, 0.99)
    }
  })

  it("locks onto the true delay in the presence of room noise", () => {
    const delaySamples = 720 // 15.0 ms at 48 kHz
    const recorded = synthesizeLoopback({
      probe,
      delaySamples,
      totalSamples: 4096,
      gain: 0.25,
      noiseAmp: 0.18,
      seed: 99
    })

    const result = estimateLoopbackLatency(probe, recorded, sampleRate)
    assert.isTrue(result.ok)
    if (result.ok) {
      assert.closeTo(result.roundTripMs, 15.0, 0.1)
      assert.isAbove(result.confidence, 0.6)
      assert.isAbove(result.peakToFloor, 10)
    }
  })

  it("rejects silence, uncorrelated noise, and too-short buffers", () => {
    const tooShort = estimateLoopbackLatency(probe, new Float32Array(100), sampleRate)
    assert.isFalse(tooShort.ok)
    if (!tooShort.ok) assert.strictEqual(tooShort.reason, "signal-too-short")

    const silent = estimateLoopbackLatency(probe, new Float32Array(2048), sampleRate)
    assert.isFalse(silent.ok)
    if (!silent.ok) assert.strictEqual(silent.reason, "no-signal")

    const nextNoise = makeNoise(123)
    const pureNoise = new Float32Array(2048)
    for (let i = 0; i < pureNoise.length; i++) pureNoise[i] = nextNoise() * 0.3
    const noisy = estimateLoopbackLatency(probe, pureNoise, sampleRate)
    assert.isFalse(noisy.ok)
    if (!noisy.ok) assert.strictEqual(noisy.reason, "low-confidence")
  })
})

describe("aggregateLatencyResults & classifyLatency", () => {
  it("takes the median across bursts and ignores failed or outlier bursts", () => {
    const bursts: ReadonlyArray<LatencyEstimate> = [
      { ok: true, lagSamples: 672, roundTripMs: 14.0, confidence: 0.9, peakToFloor: 20 },
      { ok: false, reason: "low-confidence", confidence: 0.1, peakToFloor: 1.5 },
      { ok: true, lagSamples: 682, roundTripMs: 14.2, confidence: 0.92, peakToFloor: 21 },
      { ok: true, lagSamples: 677, roundTripMs: 14.1, confidence: 0.91, peakToFloor: 20 },
      { ok: true, lagSamples: 960, roundTripMs: 20.0, confidence: 0.7, peakToFloor: 10 }
    ]

    const agg = aggregateLatencyResults(bursts)
    assert.isTrue(agg.ok)
    if (agg.ok) {
      assert.closeTo(agg.roundTripMs, 14.15, 1e-6)
      assert.strictEqual(agg.minMs, 14.0)
      assert.strictEqual(agg.maxMs, 20.0)
      assert.closeTo(agg.jitterMs, 6.0, 1e-6)
      assert.strictEqual(agg.validBursts, 4)
      assert.strictEqual(agg.totalBursts, 5)
    }
  })

  it("fails when fewer than 2 bursts succeed out of a multi-burst run", () => {
    const agg = aggregateLatencyResults([
      { ok: false, reason: "no-signal", confidence: 0, peakToFloor: 0 },
      { ok: false, reason: "no-signal", confidence: 0, peakToFloor: 0 },
      { ok: false, reason: "no-signal", confidence: 0, peakToFloor: 0 }
    ])
    assert.isFalse(agg.ok)
    if (!agg.ok) {
      assert.strictEqual(agg.reason, "no-signal")
      assert.strictEqual(agg.validBursts, 0)
    }
  })

  it("classifies latency thresholds with PipeWire fallback guidance above 20 ms", () => {
    assert.strictEqual(classifyLatency(12.5).tier, "great")
    assert.strictEqual(classifyLatency(20.0).tier, "great")

    const borderline = classifyLatency(24.0)
    assert.strictEqual(borderline.tier, "borderline")
    assert.include(borderline.guidance, "PipeWire")

    const high = classifyLatency(48.0)
    assert.strictEqual(high.tier, "high")
    assert.include(high.guidance, "PipeWire")
  })
})
