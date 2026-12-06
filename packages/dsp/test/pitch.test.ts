import { describe, expect, test } from "vitest"
import { centsOff, hzToMidi, MAX_HZ, MIN_HZ, makePitchTracker, midiToHz, semitonesOff } from "../src/pitch.ts"

/** `seconds` of a pure sine wave at `hz`. */
const sine = (hz: number, sampleRate: number, seconds = 0.2, amplitude = 0.5): Float32Array => {
  const samples = new Float32Array(Math.round(seconds * sampleRate))
  for (let i = 0; i < samples.length; i++) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate)
  }
  return samples
}

/** `seconds` of a voice-like tone at `hz`: a sine with its second harmonic. */
const tone = (hz: number, sampleRate: number, seconds = 0.2, amplitude = 0.2): Float32Array => {
  const samples = new Float32Array(Math.round(seconds * sampleRate))
  for (let i = 0; i < samples.length; i++) {
    samples[i] =
      amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate) +
      amplitude * 0.4 * Math.sin((4 * Math.PI * hz * i) / sampleRate)
  }
  return samples
}

/** Reproducible noise with no pitch to it. */
const noise = (sampleRate: number, seconds = 0.2): Float32Array => {
  let state = 0x9e3779b9
  const samples = new Float32Array(Math.round(seconds * sampleRate))
  for (let i = 0; i < samples.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    samples[i] = (state / 0xffffffff) * 2 - 1
  }
  return samples
}

/** True pitch error in cents without folding octaves, so octave errors cannot hide. */
const trueCentsError = (estimatedMidi: number, expectedMidi: number): number =>
  Math.abs((estimatedMidi - expectedMidi) * 100)

describe("the pitch tracker", () => {
  test("tracks pure synthesized sines within ±10 cents across 80-1000 Hz", () => {
    const frequencies = [80, 110, 146.83, 220, 329.63, 440, 659.25, 880, 1000]
    for (const sampleRate of [16_000, 44_100, 48_000]) {
      const tracker = makePitchTracker(sampleRate)
      for (const hz of frequencies) {
        const samples = sine(hz, sampleRate)
        const expectedMidi = hzToMidi(hz)
        for (const start of [0, 200, samples.length - tracker.span]) {
          const { midi, clarity } = tracker.estimate(samples, start)
          expect(Number.isNaN(midi), `sine ${hz} Hz at ${sampleRate} Hz`).toBe(false)
          expect(trueCentsError(midi, expectedMidi), `sine ${hz} Hz at ${sampleRate} Hz`).toBeLessThan(10)
          expect(clarity, `sine ${hz} Hz at ${sampleRate} Hz`).toBeGreaterThan(0.9)
        }
      }
    }
  })

  test("finds a sung note with harmonics within ±10 cents, at the rates it runs at", () => {
    // The mic decimates to 16 kHz, the server to a quarter of 44.1 kHz;
    // the others are the mic's own rates.
    const notes = [
      [82.41, "E2"],
      [110.0, "A2"],
      [220.0, "A3"],
      [329.63, "E4"],
      [440.0, "A4"],
      [659.25, "E5"],
      [880.0, "A5"],
      [1046.5, "C6"]
    ] as const
    for (const sampleRate of [11_025, 16_000, 44_100, 48_000]) {
      const tracker = makePitchTracker(sampleRate)
      for (const [hz, name] of notes) {
        const samples = tone(hz, sampleRate)
        const expectedMidi = hzToMidi(hz)
        for (const start of [0, 200, samples.length - tracker.span]) {
          const { midi, clarity } = tracker.estimate(samples, start)
          expect(Number.isNaN(midi), `${name} at ${sampleRate} Hz`).toBe(false)
          expect(trueCentsError(midi, expectedMidi), `${name} at ${sampleRate} Hz`).toBeLessThan(10)
          expect(clarity, `${name} at ${sampleRate} Hz`).toBeGreaterThan(0.8)
        }
      }
    }
  })

  test("follows a melody as it moves", () => {
    const sampleRate = 16_000
    const tracker = makePitchTracker(sampleRate)
    const first = tone(261.63, sampleRate, 0.25)
    const second = tone(392.0, sampleRate, 0.25)
    const melody = new Float32Array(first.length + second.length)
    melody.set(first)
    melody.set(second, first.length)
    for (const start of [0, 1000, 2000]) {
      expect(trueCentsError(tracker.estimate(melody, start).midi, 60)).toBeLessThan(10)
    }
    for (const start of [first.length, first.length + 1000]) {
      expect(trueCentsError(tracker.estimate(melody, start).midi, 67)).toBeLessThan(10)
    }
  })

  test("hears no pitch in silence or noise", () => {
    const sampleRate = 16_000
    const tracker = makePitchTracker(sampleRate)
    const quiet = new Float32Array(tracker.span * 2)
    const hiss = noise(sampleRate)
    for (const samples of [quiet, hiss]) {
      for (let start = 0; start + tracker.span <= samples.length; start += 50) {
        expect(tracker.estimate(samples, start)).toEqual({ midi: Number.NaN, clarity: 0 })
      }
    }
  })

  test("a stretch too short or out of bounds gives nothing", () => {
    const tracker = makePitchTracker(16_000)
    const samples = tone(220, 16_000)
    expect(tracker.estimate(samples, -1)).toEqual({ midi: Number.NaN, clarity: 0 })
    expect(tracker.estimate(samples, Number.NaN)).toEqual({ midi: Number.NaN, clarity: 0 })
    expect(tracker.estimate(samples, samples.length - tracker.span + 1)).toEqual({
      midi: Number.NaN,
      clarity: 0
    })
    expect(tracker.estimate(new Float32Array(tracker.span - 1), 0)).toEqual({
      midi: Number.NaN,
      clarity: 0
    })
  })

  test("reuses caller-provided output object for zero-allocation hot paths", () => {
    const tracker = makePitchTracker(16_000)
    const out = { midi: 0, clarity: 0 }
    const returned = tracker.estimate(sine(440, 16_000), 0, out)
    expect(returned).toBe(out)
    expect(trueCentsError(out.midi, 69)).toBeLessThan(10)
    expect(out.clarity).toBeGreaterThan(0.9)

    const silent = tracker.estimate(new Float32Array(tracker.span), 0, out)
    expect(silent).toBe(out)
    expect(Number.isNaN(out.midi)).toBe(true)
    expect(out.clarity).toBe(0)
  })

  test("span covers the window plus the longest voice period, and rejects invalid sample rates", () => {
    const tracker = makePitchTracker(16_000)
    // Window (0.029 s) plus max lag (ceil(rate / MIN_HZ)) plus 1 for parabolic neighbor.
    expect(tracker.span).toBe(Math.round(0.029 * 16_000) + Math.ceil(16_000 / MIN_HZ) + 1)
    expect(MAX_HZ).toBeGreaterThan(1000)
    expect(() => makePitchTracker(0)).toThrow(RangeError)
    expect(() => makePitchTracker(-48_000)).toThrow(RangeError)
    expect(() => makePitchTracker(Number.NaN)).toThrow(RangeError)
  })

  test("semitonesOff folds octaves, and centsOff is a hundredth of one", () => {
    expect(semitonesOff(72, 60)).toBe(0)
    expect(semitonesOff(59.5, 60)).toBeCloseTo(0.5, 10)
    expect(semitonesOff(66, 60)).toBe(6)
    expect(semitonesOff(48, 60)).toBe(0)
    // Below the note wraps round the same way as above it.
    expect(semitonesOff(60.75, 60.25)).toBeCloseTo(0.5, 10)
    expect(semitonesOff(-7, 5)).toBe(0)
    expect(centsOff(60.25, 60)).toBeCloseTo(25, 10)
    expect(centsOff(72.5, 60)).toBeCloseTo(50, 10)
  })

  test("converts between pitch and frequency", () => {
    expect(hzToMidi(440)).toBe(69)
    expect(hzToMidi(880)).toBe(81)
    expect(hzToMidi(220)).toBe(57)
    expect(midiToHz(69)).toBeCloseTo(440, 10)
    expect(midiToHz(60)).toBeCloseTo(261.63, 1)
    for (const midi of [40, 55.5, 69, 81.2, 96]) {
      expect(hzToMidi(midiToHz(midi))).toBeCloseTo(midi, 10)
    }
  })
})
