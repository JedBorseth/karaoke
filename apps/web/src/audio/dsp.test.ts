import { assert, describe, it } from "@effect/vitest"
import {
  computeMeterReading,
  createNoiseGateState,
  dbToLinear,
  defaultNoiseGateParams,
  generateRoomIr,
  linearToDb,
  makeSoftClipCurve,
  processNoiseGateBlock,
  silentMeterReading
} from "./dsp.ts"

describe("dB conversions", () => {
  it("converts between dBFS and linear amplitude", () => {
    assert.closeTo(dbToLinear(0), 1, 1e-6)
    assert.closeTo(dbToLinear(-6), 0.501187, 1e-4)
    assert.closeTo(dbToLinear(-45), 0.005623, 1e-5)
    assert.closeTo(linearToDb(1), 0, 1e-6)
    assert.closeTo(linearToDb(dbToLinear(-24)), -24, 1e-6)
    assert.strictEqual(linearToDb(0), -60)
    assert.strictEqual(linearToDb(-1), -60)
  })
})

describe("generateRoomIr", () => {
  it("produces deterministic stereo buffers of the requested length", () => {
    const a = generateRoomIr({ sampleRate: 48_000, durationSec: 1.0, seed: 42 })
    const b = generateRoomIr({ sampleRate: 48_000, durationSec: 1.0, seed: 42 })

    assert.strictEqual(a.sampleRate, 48_000)
    assert.strictEqual(a.left.length, 48_000)
    assert.strictEqual(a.right.length, 48_000)
    assert.deepStrictEqual(a.left, b.left)
    assert.deepStrictEqual(a.right, b.right)
  })

  it("keeps silence before pre-delay, decays exponentially, and stays decorrelated in stereo", () => {
    const sampleRate = 48_000
    const preDelaySec = 0.02
    const ir = generateRoomIr({
      sampleRate,
      durationSec: 1.2,
      decaySec: 1.0,
      preDelaySec,
      seed: 1234
    })

    const preDelaySamples = Math.round(sampleRate * preDelaySec)
    for (let i = 0; i < preDelaySamples; i++) {
      assert.strictEqual(ir.left[i], 0)
      assert.strictEqual(ir.right[i], 0)
    }

    // Compare RMS energy in early tail (0.05..0.25s) vs late tail (0.85..1.05s).
    const rmsSlice = (buf: Float32Array, startSec: number, endSec: number) => {
      const start = Math.round(startSec * sampleRate)
      const end = Math.round(endSec * sampleRate)
      let sumSq = 0
      for (let i = start; i < end; i++) {
        const s = buf[i] ?? 0
        sumSq += s * s
      }
      return Math.sqrt(sumSq / (end - start))
    }

    const earlyRms = rmsSlice(ir.left, 0.05, 0.25)
    const lateRms = rmsSlice(ir.left, 0.85, 1.05)
    assert.isAbove(earlyRms, 0)
    assert.isAbove(earlyRms / lateRms, 10)

    // Stereo L/R decorrelation and peak headroom < 1.0.
    let dot = 0
    let eL = 0
    let eR = 0
    let peak = 0
    for (let i = 0; i < ir.left.length; i++) {
      const l = ir.left[i] ?? 0
      const r = ir.right[i] ?? 0
      assert.isTrue(Number.isFinite(l) && Number.isFinite(r))
      dot += l * r
      eL += l * l
      eR += r * r
      peak = Math.max(peak, Math.abs(l), Math.abs(r))
    }
    const stereoCorr = Math.abs(dot) / Math.sqrt(eL * eR)
    assert.isBelow(stereoCorr, 0.5)
    assert.isBelow(peak, 1.0)
  })

  it("is at full strength within 10 ms of the voice by default", () => {
    const sampleRate = 48_000
    const { left, right } = generateRoomIr({ sampleRate })
    const rms = (fromMs: number, toMs: number) => {
      const from = Math.round((fromMs * sampleRate) / 1000)
      const to = Math.round((toMs * sampleRate) / 1000)
      let sum = 0
      for (let i = from; i < to; i++) sum += (left[i] ?? 0) ** 2 + (right[i] ?? 0) ** 2
      return Math.sqrt(sum / (to - from))
    }

    assert.isAbove(rms(0, 2), 0.2 * rms(10, 60))
    assert.isAbove(rms(2, 10), 0.7 * rms(10, 60))
  })
})

describe("makeSoftClipCurve", () => {
  it("is odd-symmetric, linear below threshold, monotonic, and bounded within (-1, 1)", () => {
    const threshold = 0.65
    const curve = makeSoftClipCurve(4097, threshold)
    const mid = (curve.length - 1) / 2

    // Zero crossing
    assert.closeTo(curve[mid] ?? 99, 0, 1e-6)

    for (let i = 0; i < curve.length; i++) {
      const x = (i * 2) / (curve.length - 1) - 1
      const y = curve[i] ?? 0
      // Odd symmetry
      assert.closeTo(y, -(curve[curve.length - 1 - i] ?? 0), 1e-5)
      // Strictly bounded
      assert.isBelow(Math.abs(y), 1.0)
      // Transparent unity gain inside linear region
      if (Math.abs(x) <= threshold) {
        assert.closeTo(y, x, 1e-5)
      }
      // Monotonic
      if (i > 0) {
        assert.isAtLeast(y, curve[i - 1] ?? -2)
      }
    }
  })
})

describe("processNoiseGateBlock", () => {
  it("attenuates below -45 dBFS, opens quickly on vocals, and releases smoothly", () => {
    const sampleRate = 48_000
    const blockSize = 128
    const state = createNoiseGateState()
    const input = new Float32Array(blockSize)
    const output = new Float32Array(blockSize)

    // 1. Feed quiet room noise (-60 dBFS) — gate stays closed near floor (-40 dB).
    const quietAmp = dbToLinear(-60)
    for (let b = 0; b < 20; b++) {
      input.fill(quietAmp)
      processNoiseGateBlock(input, output, state, defaultNoiseGateParams, sampleRate)
    }
    assert.isFalse(state.isOpen)
    assert.isBelow(state.gain, 0.02)

    // 2. Feed loud vocal tone (-12 dBFS) for 20 ms (~8 blocks) — fast 5 ms attack opens gate.
    const vocalAmp = dbToLinear(-12)
    for (let b = 0; b < 10; b++) {
      for (let i = 0; i < blockSize; i++) {
        const t = (b * blockSize + i) / sampleRate
        input[i] = vocalAmp * Math.sin(2 * Math.PI * 330 * t)
      }
      processNoiseGateBlock(input, output, state, defaultNoiseGateParams, sampleRate)
    }
    assert.isTrue(state.isOpen)
    assert.isAbove(state.gain, 0.9)

    // 3. Drop to silence for 30 ms (< 60 ms hold) — gate stays open.
    input.fill(0)
    for (let b = 0; b < 11; b++) {
      processNoiseGateBlock(input, output, state, defaultNoiseGateParams, sampleRate)
    }
    assert.isTrue(state.isOpen)

    // 4. Continue silence for another 500 ms — hold expires and 150 ms release closes smoothly.
    for (let b = 0; b < 190; b++) {
      processNoiseGateBlock(input, output, state, defaultNoiseGateParams, sampleRate)
    }
    assert.isFalse(state.isOpen)
    assert.isBelow(state.gain, 0.1)
  })

  it("passes audio unchanged when bypassed", () => {
    const state = createNoiseGateState()
    const input = new Float32Array([0.001, -0.002, 0.25, -0.5])
    const output = new Float32Array(input.length)
    processNoiseGateBlock(input, output, state, { ...defaultNoiseGateParams, bypass: true }, 48_000)
    assert.deepStrictEqual(output, input)
  })
})

describe("computeMeterReading", () => {
  it("computes RMS, peak, dBFS, normalized level, and clip state", () => {
    assert.deepStrictEqual(computeMeterReading(new Float32Array(0)), silentMeterReading)

    const silent = computeMeterReading(new Float32Array(256))
    assert.strictEqual(silent.level, 0)
    assert.strictEqual(silent.db, -60)
    assert.isFalse(silent.clipping)

    // Full-scale sine has RMS = 1/sqrt(2) ≈ -3.01 dBFS and peak = 1.0 (clipping).
    const fullSine = new Float32Array(512)
    for (let i = 0; i < fullSine.length; i++) {
      fullSine[i] = Math.sin((2 * Math.PI * 4 * i) / fullSine.length)
    }
    const loud = computeMeterReading(fullSine)
    assert.closeTo(loud.db, -3.01, 0.1)
    assert.isAbove(loud.level, 0.9)
    assert.isTrue(loud.clipping)
  })
})
