import { assert, describe, it } from "@effect/vitest"
import type { ChartNote, LyricLine } from "@karaoke/api"
import { chartOf } from "../src/karaoke/chart.ts"
import { joinScoops, retimeNotes, sungSyllables, vowelOnset } from "../src/karaoke/timing.ts"
import type { PitchTrack } from "../src/karaoke/track.ts"

const note = (startSeconds: number, endSeconds: number, midi: number): ChartNote => ({ startSeconds, endSeconds, midi })

/** A pitch track a hundred frames a second: each `[midi, seconds, level]` held, the level sliding to `[.., toLevel]` when given. */
const trackOf = (parts: ReadonlyArray<readonly [number, number, number, number?]>): PitchTrack => {
  const midi: Array<number> = []
  const rms: Array<number> = []
  for (const [pitch, seconds, level, toLevel = level] of parts) {
    const frames = Math.round(seconds * 100)
    for (let t = 0; t < frames; t++) {
      midi.push(pitch)
      rms.push(level + ((toLevel - level) * t) / frames)
    }
  }
  return { frameRate: 100, midi: Float32Array.from(midi), rms: Float32Array.from(rms) }
}

describe("joining scoops", () => {
  // Silence, a scoop at 58 from 0.5 s, then 60 held from 0.62 s: one level throughout.
  const scooped = trackOf([
    [Number.NaN, 0.5, 0],
    [58, 0.12, 0.2],
    [60, 0.6, 0.2],
    [Number.NaN, 0.5, 0]
  ])
  const notes = [note(0.5, 0.62, 58), note(0.62, 1.22, 60)]

  it("joins a short note to the note it slides up into, at that note's pitch", () => {
    assert.deepStrictEqual(joinScoops(notes, scooped), [note(0.5, 1.22, 60)])
  })

  it("joins it inside a word of one syllable, and not across two words", () => {
    assert.deepStrictEqual(joinScoops(notes, scooped, [{ startSeconds: 0.5, syllables: 1 }]), [note(0.5, 1.22, 60)])
    const words = [
      { startSeconds: 0.5, syllables: 1 },
      { startSeconds: 0.62, syllables: 1 }
    ]
    assert.deepStrictEqual(joinScoops(notes, scooped, words), notes)
  })

  it("keeps a note a syllable: two rising notes of a two-syllable word stay two", () => {
    assert.deepStrictEqual(joinScoops(notes, scooped, [{ startSeconds: 0.5, syllables: 2 }]), notes)
    // A third note on the word is one to spare: the scoop is joined, once.
    const three = [...notes, note(1.22, 1.6, 62)]
    assert.deepStrictEqual(joinScoops(three, scooped, [{ startSeconds: 0.5, syllables: 2 }]), [
      note(0.5, 1.22, 60),
      note(1.22, 1.6, 62)
    ])
  })

  it("leaves a note that falls, leaps, lasts, or comes after a rest", () => {
    const falls = [note(0.5, 0.62, 62), note(0.62, 1.22, 60)]
    assert.deepStrictEqual(joinScoops(falls, scooped), falls)
    const leaps = [note(0.5, 0.62, 55), note(0.62, 1.22, 60)]
    assert.deepStrictEqual(joinScoops(leaps, scooped), leaps)
    const lasts = [note(0.3, 0.62, 58), note(0.62, 1.22, 60)]
    assert.deepStrictEqual(joinScoops(lasts, scooped), lasts)
    const rests = [note(0.5, 0.56, 58), note(0.62, 1.22, 60)]
    assert.deepStrictEqual(joinScoops(rests, scooped), rests)
  })

  it("leaves two notes with a consonant between them: the voice dips", () => {
    const dipped = trackOf([
      [Number.NaN, 0.5, 0],
      [58, 0.1, 0.2],
      [58, 0.02, 0.05],
      [60, 0.6, 0.2]
    ])
    assert.deepStrictEqual(joinScoops(notes, dipped), notes)
  })

  it("joins a scoop the pitch track cut in two, whole", () => {
    const steps = [note(0.5, 0.56, 58), note(0.56, 0.62, 59), note(0.62, 1.22, 60)]
    assert.deepStrictEqual(joinScoops(steps, scooped), [note(0.5, 1.22, 60)])
    // A scoop is short: a longer climb is not all one note.
    const climb = [note(0.26, 0.44, 59), note(0.44, 0.62, 60), note(0.62, 1.22, 61)]
    assert.deepStrictEqual(joinScoops(climb, trackOf([[60, 1.3, 0.2]])), [note(0.26, 0.44, 59), note(0.44, 1.22, 61)])
  })

  it("counts the syllables a word is sung on", () => {
    assert.deepStrictEqual(
      ["stay", "late", "dates", "liked", "little", "wanted", "roses", "coming", "everybody", "hmm", "I'm"].map(
        sungSyllables
      ),
      [1, 1, 1, 1, 2, 2, 2, 2, 5, 1, 1]
    )
  })
})

describe("starting a note at its vowel", () => {
  it("moves a start to where the voice opens up after a voiced consonant", () => {
    // "na": pitch from 0.5 s, quiet through the "n", the vowel up over 0.58 to 0.62 s.
    const track = trackOf([
      [Number.NaN, 0.5, 0],
      [60, 0.08, 0.02],
      [60, 0.04, 0.02, 0.2],
      [60, 0.5, 0.2]
    ])
    // 70% of the way up from 0.02 to 0.2, on the ramp.
    assert.closeTo(vowelOnset(track, 0.5, 1.12), 0.58 + 0.7 * 0.04, 0.011)
    assert.closeTo(retimeNotes([note(0.5, 1.12, 60)], track)[0]?.startSeconds ?? 0, 0.608, 0.011)
  })

  it("starts a note sung straight out of a rest where its voice comes up, a frame or two before its pitch", () => {
    const track = trackOf([
      [Number.NaN, 0.47, 0],
      [Number.NaN, 0.03, 0, 0.2],
      [60, 0.5, 0.2]
    ])
    const onset = vowelOnset(track, 0.5, 1)
    assert.isBelow(onset, 0.5)
    assert.isAbove(onset, 0.47)
  })

  it("starts a note sung in one breath with the note before it at the rise after the dip between them", () => {
    // Two notes, the pitch changing at 1 s in the middle of an "m": the vowel opens at 1.06 s.
    const track = trackOf([
      [Number.NaN, 0.5, 0],
      [60, 0.44, 0.2],
      [60, 0.06, 0.03],
      [62, 0.05, 0.03],
      [62, 0.02, 0.03, 0.2],
      [62, 0.5, 0.2]
    ])
    const retimed = retimeNotes([note(0.5, 1, 60), note(1, 1.57, 62)], track, { joinScoops: false })
    assert.strictEqual(retimed[0]?.endSeconds, 1)
    assert.closeTo(retimed[1]?.startSeconds ?? 0, 1.065, 0.011)
  })

  it("leaves a start with no dip before it, or whose rise is far from it", () => {
    // A change of pitch on one vowel.
    const legato = trackOf([
      [60, 0.5, 0.2],
      [62, 0.5, 0.2]
    ])
    assert.strictEqual(vowelOnset(legato, 0.5, 1, 0.5), 0.5)
    // A note that swells slowly: its start is where its voice starts.
    const swell = trackOf([
      [Number.NaN, 0.5, 0],
      [60, 0.4, 0.01, 0.2],
      [60, 0.4, 0.2]
    ])
    assert.strictEqual(vowelOnset(swell, 0.5, 1.3), 0.5)
  })

  it("never starts a note before the one before it ends, or leaves it too short to sing", () => {
    const track = trackOf([
      [60, 0.5, 0.2],
      [Number.NaN, 0.02, 0, 0.2],
      [62, 0.5, 0.2]
    ])
    const [, second] = retimeNotes([note(0, 0.5, 60), note(0.52, 1.02, 62)], track)
    assert.isAtLeast(second?.startSeconds ?? 0, 0.5)
    // A short note whose level comes up late keeps 80 ms.
    const late = trackOf([
      [Number.NaN, 0.5, 0],
      [60, 0.1, 0.01],
      [60, 0.02, 0.2]
    ])
    const [short] = retimeNotes([note(0.5, 0.62, 60)], late)
    assert.isAtMost(short?.startSeconds ?? 1, 0.62 - 0.08 + 1e-9)
  })

  it("keeps the notes in order, none over another", () => {
    const track = trackOf([
      [Number.NaN, 0.2, 0],
      [57, 0.1, 0.05, 0.2],
      [60, 0.3, 0.2],
      [60, 0.05, 0.04],
      [62, 0.3, 0.04, 0.25],
      [Number.NaN, 0.1, 0],
      [59, 0.4, 0.1]
    ])
    const notes = [note(0.2, 0.3, 57), note(0.3, 0.62, 60), note(0.65, 0.95, 62), note(1.05, 1.45, 59)]
    const retimed = retimeNotes(notes, track)
    retimed.forEach((found, i) => {
      assert.isAbove(found.endSeconds - found.startSeconds, 0.079)
      assert.isAtLeast(found.startSeconds, retimed[i - 1]?.endSeconds ?? 0)
    })
  })
})

describe("the chart's notes, retimed", () => {
  const lyric = (startSeconds: number, text: string): LyricLine => ({ startSeconds, text, words: [] })
  // "stay" slid up into from 0.5 s, then "now" after a rest.
  const track = trackOf([
    [Number.NaN, 0.5, 0],
    [58, 0.12, 0.2],
    [60, 0.6, 0.2],
    [Number.NaN, 0.4, 0],
    [62, 0.5, 0.2],
    [Number.NaN, 0.5, 0]
  ])

  it("joins the scoop by default, and leaves the notes as found when asked", () => {
    const lines = [lyric(0.5, "stay"), lyric(1.62, "now")]
    const found = chartOf(track, lines, null, { retime: false })
    const retimed = chartOf(track, lines)
    assert.deepStrictEqual(
      found.notes.map((heard) => Math.round(heard.midi)),
      [58, 60, 62]
    )
    assert.deepStrictEqual(
      retimed.notes.map((heard) => Math.round(heard.midi)),
      [60, 62]
    )
    assert.closeTo(retimed.notes[0]?.startSeconds ?? 0, 0.5, 0.02)
    // Each line counts its notes as they are now.
    assert.deepStrictEqual(
      found.lines.map((line) => line.noteCount),
      [2, 1]
    )
    assert.deepStrictEqual(
      retimed.lines.map((line) => line.noteCount),
      [1, 1]
    )
  })
})
