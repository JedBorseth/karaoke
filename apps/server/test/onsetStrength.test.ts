import { assert, describe, it } from "@effect/vitest"
import { onsetStrength } from "../src/karaoke/onsetStrength.ts"

const RATE = 16_000
const HOP = 256

/** A voice-like tone: `harmonics` partials of `hz`, each at `level`. */
const tone = (out: Float32Array, from: number, to: number, hz: number, level: (harmonic: number) => number) => {
  for (let i = from; i < to; i++) {
    let sample = 0
    for (let harmonic = 1; harmonic <= 20; harmonic++) {
      sample += level(harmonic) * Math.sin((2 * Math.PI * hz * harmonic * i) / RATE)
    }
    out[i] = (out[i] ?? 0) + sample
  }
}

/** The frame the strength peaks at within `seconds` of `at`, and that peak. */
const peakNear = (strength: Float32Array, at: number, seconds = 0.06) => {
  let best = 0
  let frame = -1
  for (let t = 0; t < strength.length; t++) {
    const time = (t * HOP) / RATE
    if (Math.abs(time - at) <= seconds && (strength[t] ?? 0) > best) {
      best = strength[t] ?? 0
      frame = t
    }
  }
  return { strength: best, seconds: (frame * HOP) / RATE }
}

describe("how strongly something starts in the vocals", () => {
  const frames = Math.floor((2 * RATE) / HOP)
  const dark = (harmonic: number) => 0.1 / harmonic ** 2
  const bright = (harmonic: number) => (harmonic >= 8 && harmonic <= 12 ? 0.05 : 0.1 / harmonic ** 2)

  it("peaks where a voice starts, and where its vowel changes on a held pitch", () => {
    const audio = new Float32Array(2 * RATE)
    // "ooh" from 0.5 s, turning "ee" (the same pitch, brighter) at 1.2 s, until 1.7 s.
    tone(audio, 0.5 * RATE, 1.2 * RATE, 220, dark)
    tone(audio, 1.2 * RATE, 1.7 * RATE, 220, bright)
    const strength = onsetStrength(audio, RATE, HOP, frames)
    assert.strictEqual(strength.length, frames)
    const start = peakNear(strength, 0.5)
    const vowel = peakNear(strength, 1.2)
    assert.isTrue(start.strength > 1, `start ${start.strength}`)
    assert.closeTo(start.seconds, 0.5, 0.04)
    assert.isTrue(vowel.strength > 0.8, `vowel ${vowel.strength}`)
    assert.closeTo(vowel.seconds, 1.2, 0.04)
    // Nothing starts while the vowel holds, or when the voice stops.
    const holding = Math.max(
      ...Array.from(strength.subarray(Math.ceil((0.6 * RATE) / HOP), Math.floor((1.1 * RATE) / HOP)))
    )
    assert.isTrue(holding < 0.2, `holding ${holding}`)
    assert.isTrue(peakNear(strength, 1.75, 0.04).strength < 0.2)
  })

  it("shows little for vibrato, the pitch moving and nothing starting", () => {
    const audio = new Float32Array(2 * RATE)
    let phase = 0
    for (let i = 0.3 * RATE; i < 1.8 * RATE; i++) {
      // A semitone either side of 220 Hz, 6 times a second.
      phase += (2 * Math.PI * 220 * 2 ** (Math.sin((2 * Math.PI * 6 * i) / RATE) / 12)) / RATE
      for (let harmonic = 1; harmonic <= 20; harmonic++)
        audio[i] = (audio[i] ?? 0) + dark(harmonic) * Math.sin(phase * harmonic)
    }
    const strength = onsetStrength(audio, RATE, HOP, frames)
    const held = Math.max(
      ...Array.from(strength.subarray(Math.ceil((0.4 * RATE) / HOP), Math.floor((1.7 * RATE) / HOP)))
    )
    assert.isTrue(held < 0.4, `vibrato ${held}`)
  })

  it("is nothing for silence", () => {
    const strength = onsetStrength(new Float32Array(RATE), RATE, HOP, 62)
    assert.isTrue(strength.every((value) => value === 0))
  })
})
