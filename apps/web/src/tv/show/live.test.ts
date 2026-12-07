import { assert, describe, it } from "@effect/vitest"
import { bandLevel, makeLiveCues } from "./live.ts"

const sampleRate = 48_000
// 1024 bins of 23.4 Hz.
const spectrum = (bass: number, middle: number, high: number) =>
  Uint8Array.from({ length: 1024 }, (_, i) => {
    const hz = (i * sampleRate) / 2 / 1024
    return Math.round(255 * (hz < 150 ? bass : hz < 5000 ? middle : high))
  })

describe("live cues", () => {
  it("reads a band's level", () => {
    assert.closeTo(bandLevel(spectrum(1, 0, 0), sampleRate, 30, 140), 1, 1e-9)
    assert.strictEqual(bandLevel(spectrum(1, 0, 0), sampleRate, 6000, 14000), 0)
  })

  it("hears a kick as a jump in the bass, and lets it die away", () => {
    const cues = makeLiveCues("silk")
    let t = 0
    for (; t < 2; t += 1 / 60) cues.next(spectrum(0.2, 0.3, 0.1), sampleRate, t)
    const hit = cues.next(spectrum(0.9, 0.3, 0.1), sampleRate, t)
    assert.isAbove(hit.kick, 0.5)
    let after = hit
    for (let k = 1; k <= 30; k++) after = cues.next(spectrum(0.2, 0.3, 0.1), sampleRate, t + k / 60)
    assert.isBelow(after.kick, 0.1)
  })

  it("hears kicks in a loud mix, where the analyser's decibels move only a little", () => {
    const cues = makeLiveCues("silk")
    // 120 bpm: the bass band sits at 0.68 and each kick lifts it to 0.8 (about 8 dB) for a frame or two.
    let loudest = 0
    for (let frame = 0; frame < 360; frame++) {
      const t = frame / 60
      const bass = frame % 30 < 2 ? 0.8 : 0.68
      const next = cues.next(spectrum(bass, 0.6, 0.4), sampleRate, t)
      if (t > 2) loudest = Math.max(loudest, next.kick)
    }
    assert.isAbove(loudest, 0.4)
  })

  it("goes harder as the music gets louder", () => {
    const cues = makeLiveCues("aurora")
    let quiet = cues.next(spectrum(0.1, 0.1, 0.05), sampleRate, 0)
    for (let t = 0; t < 4; t += 1 / 60) quiet = cues.next(spectrum(0.1, 0.1, 0.05), sampleRate, t)
    let loud = quiet
    for (let t = 4; t < 8; t += 1 / 60) loud = cues.next(spectrum(0.8, 0.7, 0.5), sampleRate, t)
    assert.isAbove(loud.intensity, quiet.intensity)
    assert.strictEqual(loud.scene, "aurora")
  })
})
