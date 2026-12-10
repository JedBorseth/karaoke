import { assert, describe, it } from "@effect/vitest"
import { evidenceOf, heldOf, segmentNotes, tuningOfFrames } from "../src/karaoke/segment.ts"
import type { PitchTrack } from "../src/karaoke/track.ts"

/** SwiftF0's frame rate: 16 ms a frame. */
const RATE = 62.5

interface Part {
  /** The pitch each frame, `into` seconds into the part: a number holds it; NaN is a rest. */
  readonly midi: number | ((into: number) => number)
  readonly seconds: number
  /** The tracker's confidence (0.9 unless given), and the level (0.2). */
  readonly confidence?: number
  readonly rms?: number | ((into: number) => number)
  /** An onset this strong where the part starts. */
  readonly onset?: number
}

/** A pitch track as SwiftF0 makes them, part after part. */
const sung = (parts: ReadonlyArray<Part>, withOnsets = true): PitchTrack => {
  const midi: Array<number> = []
  const faint: Array<number> = []
  const confidence: Array<number> = []
  const rms: Array<number> = []
  const onset: Array<number> = []
  for (const part of parts) {
    const count = Math.round(part.seconds * RATE)
    for (let k = 0; k < count; k++) {
      const into = k / RATE
      const pitch = typeof part.midi === "number" ? part.midi : part.midi(into)
      const sure = Number.isNaN(pitch) ? 0.02 : (part.confidence ?? 0.9)
      midi.push(sure >= 0.5 ? pitch : Number.NaN)
      faint.push(sure >= 0.5 ? Number.NaN : pitch)
      confidence.push(sure)
      const level = part.rms ?? 0.2
      rms.push(Number.isNaN(pitch) ? 0.001 : typeof level === "number" ? level : level(into))
      onset.push(k === 0 ? (part.onset ?? 0) : 0.05)
    }
  }
  return {
    frameRate: RATE,
    midi: Float32Array.from(midi),
    rms: Float32Array.from(rms),
    confidence: Float32Array.from(confidence),
    faint: Float32Array.from(faint),
    ...(withOnsets ? { onset: Float32Array.from(onset) } : {}),
    tracker: "swiftf0"
  }
}

const rest = (seconds: number): Part => ({ midi: Number.NaN, seconds })
const rounded = (notes: ReadonlyArray<{ readonly midi: number }>) => notes.map((note) => Math.round(note.midi))

describe("the notes, from the vocals alone", () => {
  it("finds a sung line's notes at their times, a note starting a frame after the voice", () => {
    const notes = segmentNotes(
      sung([
        rest(0.48),
        { midi: 57, seconds: 0.64 },
        { midi: 60, seconds: 0.4 },
        rest(0.32),
        { midi: 64, seconds: 0.8 }
      ])
    )
    assert.deepStrictEqual(rounded(notes), [57, 60, 64])
    assert.closeTo(notes[0]?.startSeconds ?? 0, 0.48 + 0.016, 1e-6)
    // A note that follows another starts where the pitch changes.
    assert.closeTo(notes[1]?.startSeconds ?? 0, 1.12, 1e-6)
    assert.closeTo(notes[0]?.endSeconds ?? 0, 1.12, 1e-6)
    assert.closeTo(notes[2]?.startSeconds ?? 0, 1.84 + 0.016, 1e-6)
    assert.closeTo(notes[2]?.endSeconds ?? 0, 2.64, 1e-6)
  })

  it("keeps vibrato one note, a semitone either side at 6 Hz", () => {
    const notes = segmentNotes(
      sung([rest(0.3), { midi: (into) => 64 + Math.sin(2 * Math.PI * 6 * into), seconds: 2 }, rest(0.3)])
    )
    assert.strictEqual(notes.length, 1)
    assert.closeTo(notes[0]?.midi ?? 0, 64, 0.5)
    assert.closeTo((notes[0]?.endSeconds ?? 0) - (notes[0]?.startSeconds ?? 0), 2, 0.05)
  })

  it("keeps the scoop into a note with it, and the note's pitch is where it settles", () => {
    // 100 ms up from two semitones below, then held.
    const scoop = (into: number) => (into < 0.1 ? 60 + (into / 0.1) * 2 : 62)
    const notes = segmentNotes(sung([rest(0.3), { midi: scoop, seconds: 0.7 }, rest(0.3)]))
    assert.strictEqual(notes.length, 1)
    assert.closeTo(notes[0]?.midi ?? 0, 62, 0.1)
    // Its first frames, furthest from the note, may be left to the rest before it.
    const start = notes[0]?.startSeconds ?? 0
    assert.isTrue(start >= 0.3 && start <= 0.3 + 0.064, `starts at ${start}`)
  })

  it("cuts a slide between two notes once, inside the slide", () => {
    // 60 held, 100 ms sliding up four semitones, 64 held.
    const slide = (into: number) => (into < 0.5 ? 60 : into < 0.6 ? 60 + ((into - 0.5) / 0.1) * 4 : 64)
    const notes = segmentNotes(sung([rest(0.3), { midi: slide, seconds: 1.1 }, rest(0.3)]))
    assert.deepStrictEqual(rounded(notes), [60, 64])
    const cut = notes[1]?.startSeconds ?? 0
    assert.isTrue(cut >= 0.8 - 0.02 && cut <= 0.9 + 0.02, `cut at ${cut}`)
    assert.strictEqual(notes[0]?.endSeconds, cut)
  })

  it("cuts the syllables sung on one pitch where each one's onset is", () => {
    // "on-ly a kiss" on one pitch: the level dips between the syllables and the onset strength peaks as each starts.
    const dip = (into: number) => (into < 0.05 ? 0.1 : 0.2)
    const syllable = (seconds: number): Part => ({ midi: 61, seconds, rms: dip, onset: 1.4 })
    const line = [rest(0.3), syllable(0.24), syllable(0.24), syllable(0.16), syllable(0.4), rest(0.3)]
    const notes = segmentNotes(sung(line))
    assert.deepStrictEqual(rounded(notes), [61, 61, 61, 61])
    assert.deepStrictEqual(
      notes.map((note) => Math.round(note.startSeconds * 1000)),
      [320, 544, 784, 944]
    )
    // Each ends where the next starts.
    assert.strictEqual(notes[0]?.endSeconds, notes[1]?.startSeconds)
    // Without the onset strength (an older track) the pitch alone holds them as one.
    assert.strictEqual(segmentNotes(sung(line, false)).length, 1)
  })

  it("leaves weak onsets alone, and onsets too near a note's ends", () => {
    const notes = segmentNotes(
      sung([
        rest(0.3),
        { midi: 61, seconds: 0.4 },
        // Vibrato's flux, not a syllable.
        { midi: 61, seconds: 0.4, onset: 0.5 },
        // 50 ms before the note ends.
        { midi: 61, seconds: 0.048, onset: 1.5 },
        rest(0.3)
      ])
    )
    assert.strictEqual(notes.length, 1)
  })

  it("keeps the tracker's slip to the octave, or to a harmony, inside the note", () => {
    const octave = segmentNotes(
      sung([rest(0.3), { midi: 62, seconds: 0.4 }, { midi: 74, seconds: 0.096 }, { midi: 62, seconds: 0.4 }, rest(0.3)])
    )
    assert.deepStrictEqual(rounded(octave), [62])
    assert.closeTo((octave[0]?.endSeconds ?? 0) - (octave[0]?.startSeconds ?? 0), 0.9, 0.03)
    // A fourth below for three frames: the backing vocal, not the singer.
    const harmony = segmentNotes(
      sung([rest(0.3), { midi: 72, seconds: 0.4 }, { midi: 67, seconds: 0.048 }, { midi: 72, seconds: 0.4 }, rest(0.3)])
    )
    assert.deepStrictEqual(rounded(harmony), [72])
    // Held, the lower pitch is a note of its own.
    const sungLower = segmentNotes(
      sung([rest(0.3), { midi: 72, seconds: 0.4 }, { midi: 67, seconds: 0.3 }, { midi: 72, seconds: 0.4 }, rest(0.3)])
    )
    assert.deepStrictEqual(rounded(sungLower), [72, 67, 72])
  })

  it("hears a soft syllable the tracker is unsure of, when its pitch holds and it is loud enough", () => {
    const soft = segmentNotes(sung([rest(0.3), { midi: 60, seconds: 0.3, confidence: 0.4 }, rest(0.3)]))
    assert.deepStrictEqual(rounded(soft), [60])
    // Unsure frames inside a note don't break it.
    const held = segmentNotes(
      sung([
        rest(0.3),
        { midi: 60, seconds: 0.3 },
        { midi: 60, seconds: 0.1, confidence: 0.3 },
        { midi: 60, seconds: 0.3 },
        rest(0.3)
      ])
    )
    assert.strictEqual(held.length, 1)
    // Too unsure, or too quiet (what the separation left behind), is no note.
    assert.deepStrictEqual(segmentNotes(sung([rest(0.3), { midi: 60, seconds: 0.3, confidence: 0.15 }, rest(0.3)])), [])
    const quiet = segmentNotes(
      sung([
        { midi: 60, seconds: 1 },
        { midi: 60, seconds: 1, rms: 0.005 }
      ])
    )
    assert.strictEqual(quiet.length, 1)
    assert.closeTo(quiet[0]?.endSeconds ?? 0, 1, 0.02)
  })

  it("drops a blip too short to sing, and bridges a gap too short to be a rest", () => {
    const notes = segmentNotes(
      sung([
        rest(0.3),
        { midi: 62, seconds: 0.4 },
        rest(0.048),
        { midi: 62, seconds: 0.4 },
        rest(0.3),
        { midi: 70, seconds: 0.048 },
        rest(0.3)
      ])
    )
    assert.deepStrictEqual(rounded(notes), [62])
    assert.closeTo(notes[0]?.endSeconds ?? 0, 1.148, 0.02)
  })

  it("starts a note that goes up where its syllable starts, before the pitch arrives", () => {
    // The syllable starts on the old pitch (an onset), and the voice reaches the new one 112 ms later.
    const notes = segmentNotes(
      sung([
        rest(0.3),
        { midi: 66, seconds: 0.5 },
        { midi: 66, seconds: 0.112, onset: 0.7 },
        { midi: 68, seconds: 0.5 },
        rest(0.3)
      ])
    )
    assert.deepStrictEqual(rounded(notes), [66, 68])
    assert.closeTo(notes[1]?.startSeconds ?? 0, 0.8, 1e-6)
    // Going down, the onset is looked for after the change only: the pitch falls away before the next syllable.
    const down = segmentNotes(
      sung([
        rest(0.3),
        { midi: 66, seconds: 0.5 },
        { midi: 66, seconds: 0.112, onset: 0.7 },
        { midi: 64, seconds: 0.096 },
        { midi: 64, seconds: 0.5, onset: 0.7 },
        rest(0.3)
      ])
    )
    assert.deepStrictEqual(rounded(down), [66, 64])
    assert.closeTo(down[1]?.startSeconds ?? 0, 0.3 + 0.5 + 0.112 + 0.096, 1e-6)
  })

  it("hears the notes on the song's own tuning", () => {
    // A recording 40 cents sharp: its semitones sit at .4, and 61.9 is nearer 62.4 than 61.4.
    const track = sung([
      rest(0.3),
      { midi: 60.4, seconds: 0.5 },
      { midi: 62.4, seconds: 0.5 },
      { midi: 61.9, seconds: 0.5 },
      rest(0.3)
    ])
    const { voice, pitch } = evidenceOf(track)
    assert.closeTo(tuningOfFrames(pitch, voice), 0.4, 0.2)
    assert.strictEqual(heldOf(track).length, 2)
  })

  it("works at another frame rate, without the tracker's confidence (YIN's tracks)", () => {
    const frameRate = 100
    const midi: Array<number> = []
    for (let t = 0; t < 30; t++) midi.push(Number.NaN)
    for (let t = 0; t < 150; t++) midi.push(62 + 0.4 * Math.sin((2 * Math.PI * 5 * t) / frameRate))
    for (let t = 0; t < 20; t++) midi.push(Number.NaN)
    for (let t = 0; t < 3; t++) midi.push(70)
    for (let t = 0; t < 20; t++) midi.push(Number.NaN)
    for (let t = 0; t < 50; t++) midi.push(65)
    const notes = segmentNotes({
      frameRate,
      midi: Float32Array.from(midi),
      rms: Float32Array.from(midi, (value) => (Number.isNaN(value) ? 0 : 0.2))
    })
    assert.deepStrictEqual(rounded(notes), [62, 65])
    assert.closeTo(notes[0]?.endSeconds ?? 0, 1.8, 0.02)
  })

  it("has no notes for silence", () => {
    assert.deepStrictEqual(segmentNotes(sung([rest(2)])), [])
    assert.deepStrictEqual(segmentNotes({ frameRate: RATE, midi: new Float32Array(0), rms: new Float32Array(0) }), [])
  })
})
