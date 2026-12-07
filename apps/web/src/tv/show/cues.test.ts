import { assert, describe, it } from "@effect/vitest"
import { madeUpShow } from "../../testing/fixtures.ts"
import { cuesOf, envelopeAt, keyAt, keyColors, lastAtOrBefore, phaseAt, pulseAt, sectionIndexAt } from "./cues.ts"

const cues = cuesOf(madeUpShow())

describe("cues", () => {
  it("unpacks every envelope, a byte a frame", () => {
    assert.strictEqual(cues.envelopes.mix.length, 3000)
    assert.closeTo(envelopeAt(cues, "mix", 4), 0.2, 0.01)
    assert.closeTo(envelopeAt(cues, "mix", 40), 1, 0.01)
    assert.closeTo(envelopeAt(cues, "vocals", 40), 0.8, 0.01)
    // Past the end: the last frame.
    assert.closeTo(envelopeAt(cues, "mix", 1000), 0.3, 0.01)
  })

  it("reads between frames", () => {
    // The verse starts at 8 s: halfway between its frame and the one before, halfway between their levels.
    assert.closeTo(envelopeAt(cues, "mix", 8 - 0.01), (0.2 + 0.5) / 2, 0.01)
  })

  it("finds the last mark at or before a time", () => {
    const marks = Float64Array.from([1, 2, 3])
    assert.strictEqual(lastAtOrBefore(marks, 0.5), -1)
    assert.strictEqual(lastAtOrBefore(marks, 2), 1)
    assert.strictEqual(lastAtOrBefore(marks, 9), 2)
  })

  it("rings a hit as hard as it was, and lets it die away", () => {
    assert.closeTo(pulseAt(cues.hits.Kick, 10, 0.1), 1, 1e-9)
    assert.closeTo(pulseAt(cues.hits.Kick, 10.1, 0.1), Math.exp(-1), 1e-6)
    assert.closeTo(pulseAt(cues.hits.Snare, 10.5, 0.1), 0.9, 1e-6)
    assert.strictEqual(pulseAt({ times: new Float64Array(), strengths: new Float32Array() }, 3, 0.1), 0)
  })

  it("counts beats and bars, and keeps counting before the first and after the last", () => {
    assert.deepStrictEqual(phaseAt(cues.beats, 10.25, 0.5), { index: 20, phase: 0.5 })
    assert.deepStrictEqual(phaseAt(cues.downbeats, 11, 2), { index: 5, phase: 0.5 })
    const marks = Float64Array.from([1, 2])
    assert.deepStrictEqual(phaseAt(marks, 0.75, 1), { index: -1, phase: 0.75 })
    assert.deepStrictEqual(phaseAt(marks, 3.5, 1), { index: 2, phase: 0.5 })
  })

  it("knows the section", () => {
    assert.strictEqual(cues.sections[sectionIndexAt(cues, 33)]?.kind, "Chorus")
    assert.strictEqual(cues.sections[sectionIndexAt(cues, 0)]?.kind, "Intro")
  })

  it("colors the harmony by where it sits on the circle of fifths", () => {
    // A minor: A, C and E sit at 3, 0 and 4 twelfths round the circle; A, the loudest, pulls hardest.
    const { hue, strength } = keyAt(cues, 30)
    assert.closeTo(hue, 0.21, 0.02)
    assert.isAbove(strength, 0.6)
    // Every pitch at once points nowhere.
    const flat = keyColors(new Uint8Array(12 * 20).fill(255), 10)
    assert.isBelow(flat.strength[10] ?? 1, 0.01)
  })

  it("sorts the drum hits by kind", () => {
    assert.strictEqual(cues.hits.Kick.times.length, 120)
    assert.strictEqual(cues.hits.Snare.times.length, 60)
    assert.strictEqual(cues.hits.Hat.times.length, 0)
  })
})
