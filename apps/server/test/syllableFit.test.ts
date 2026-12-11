import { assert, describe, it } from "@effect/vitest"
import type { ChartNote } from "@karaoke/api"
import { endWhereFading } from "../src/karaoke/noteEnds.ts"
import { fitNotesToSyllables, joinInsideSyllables, leadOnly, startAtSyllables } from "../src/karaoke/syllableFit.ts"
import type { SungSyllable } from "../src/karaoke/syllableNotes.ts"
import type { PitchTrack } from "../src/karaoke/track.ts"

const note = (startSeconds: number, endSeconds: number, midi: number): ChartNote => ({ startSeconds, endSeconds, midi })
const rounded = (notes: ReadonlyArray<ChartNote>) =>
  notes.map((found) => [Number(found.startSeconds.toFixed(3)), Number(found.endSeconds.toFixed(3)), found.midi])

/** Four seconds of track at 100 frames a second, one level throughout, with onset peaks at `onsets` (seconds). */
const trackWith = (onsets: ReadonlyArray<number> | null, rms: (seconds: number) => number = () => 0.2): PitchTrack => {
  const frames = 400
  const onset = new Float32Array(frames)
  for (const seconds of onsets ?? []) onset[Math.round(seconds * 100)] = 1
  return {
    frameRate: 100,
    midi: new Float32Array(frames).fill(60),
    rms: Float32Array.from({ length: frames }, (_, t) => rms(t / 100)),
    ...(onsets === null ? {} : { onset })
  }
}

const syllable = (startSeconds: number, word: number, backing = false): SungSyllable => ({
  startSeconds,
  line: 0,
  word,
  first: true,
  backing
})

describe("starting a note at each syllable", () => {
  it("moves the note heard starting near a syllable onto it, and the note before ends there", () => {
    const heard = [note(0.5, 1.06, 60), note(1.06, 1.6, 62)]
    assert.deepStrictEqual(rounded(startAtSyllables(trackWith([]), heard, [0.5, 1], [])), [
      [0.5, 1, 60],
      [1, 1.6, 62]
    ])
  })

  it("cuts a held note at a syllable where something new starts, and not where nothing does", () => {
    // "on-ly" on one pitch: the onset strength peaks at 1 s, where the second syllable is.
    const heard = [note(0.5, 1.6, 60)]
    assert.deepStrictEqual(rounded(startAtSyllables(trackWith([1.02]), heard, [0.5, 1], [])), [
      [0.5, 1, 60],
      [1, 1.6, 60]
    ])
    // The alignment put a syllable where the voice shows nothing new: likely misplaced, so no cut.
    assert.deepStrictEqual(rounded(startAtSyllables(trackWith([]), heard, [0.5, 1], [])), [[0.5, 1.6, 60]])
    // A track from before onsets were kept: the syllable is taken at its word.
    assert.strictEqual(startAtSyllables(trackWith(null), heard, [0.5, 1], []).length, 2)
  })

  it("adds a syllable's own note where nothing was heard, up to the next note", () => {
    const heard = [note(0.5, 1, 60), note(1.5, 2, 62)]
    const own = [note(0.5, 1, 60), note(1.2, 1.7, 64)]
    assert.deepStrictEqual(rounded(startAtSyllables(trackWith([]), heard, [0.5, 1.2], own)), [
      [0.5, 1, 60],
      [1.2, 1.5, 64],
      [1.5, 2, 62]
    ])
    // Without a note of its own (no pitch heard in it), none.
    assert.deepStrictEqual(rounded(startAtSyllables(trackWith([]), heard, [0.5, 1.2], [])), rounded(heard))
  })
})

describe("joining what isn't a new note inside a syllable", () => {
  it("joins notes on one pitch inside a syllable, and keeps them apart across syllables", () => {
    const notes = [note(0.5, 0.8, 60), note(0.8, 1.2, 60.4), note(1.2, 1.5, 60)]
    const joined = joinInsideSyllables(notes, [0.5, 1.2])
    assert.deepStrictEqual(
      rounded(joined).map(([start, end]) => [start, end]),
      [
        [0.5, 1.2],
        [1.2, 1.5]
      ]
    )
    // At the pitch the two hold between them, by length.
    assert.closeTo(joined[0]?.midi ?? 0, (0.3 * 60 + 0.4 * 60.4) / 0.7, 1e-9)
  })

  it("joins a syllable's short first note to the longer one it slides up into", () => {
    const notes = [note(0.5, 0.62, 58), note(0.62, 1.2, 60)]
    assert.deepStrictEqual(rounded(joinInsideSyllables(notes, [0.5])), [[0.5, 1.2, 60]])
    // Down into a note, or a new syllable, it is a note of its own.
    assert.strictEqual(joinInsideSyllables([note(0.5, 0.62, 62), note(0.62, 1.2, 60)], [0.5]).length, 2)
    assert.strictEqual(joinInsideSyllables(notes, [0.5, 0.62]).length, 2)
  })

  it("keeps a syllable carried over two pitches as two notes", () => {
    const notes = [note(0.5, 0.9, 60), note(0.9, 1.3, 62)]
    assert.deepStrictEqual(rounded(joinInsideSyllables(notes, [0.5])), rounded(notes))
  })
})

describe("keeping the lead's notes", () => {
  const lines = [
    { startSeconds: 1, endSeconds: 2, found: true },
    { startSeconds: 3, endSeconds: 4, found: true },
    { startSeconds: 5, endSeconds: 6, found: false }
  ]

  it("drops what no syllable accounts for in a line found, and keeps notes in a line not found", () => {
    const notes = [note(1, 1.3, 60), note(1.3, 1.5, 62), note(1.7, 1.9, 67), note(5.2, 5.5, 60)]
    // The syllables speak for 1 to 1.5 s; "(ooh)" at 1.7 s is backing.
    assert.deepStrictEqual(rounded(leadOnly(notes, [1], [[1, 1.5]], lines)), [
      [1, 1.3, 60],
      [1.3, 1.5, 62],
      [5.2, 5.5, 60]
    ])
  })

  it("drops what is sung between lines found, and keeps it beside a line not found", () => {
    const notes = [note(2.4, 2.6, 60), note(4.4, 4.6, 60), note(0.2, 0.4, 60), note(6.5, 6.7, 60)]
    assert.deepStrictEqual(rounded(leadOnly(notes, [], [], lines)), [
      [4.4, 4.6, 60],
      [6.5, 6.7, 60]
    ])
  })

  it("leaves the notes heard as they are when no syllable was lined up", () => {
    const heard = [note(0.5, 1.6, 60), note(2.4, 2.6, 62)]
    assert.deepStrictEqual(fitNotesToSyllables(trackWith([1]), heard, [], [], [], lines), heard)
    // Backing vocals' syllables don't count as the lead's.
    assert.deepStrictEqual(fitNotesToSyllables(trackWith([1]), heard, [syllable(1, 0, true)], [], [], lines), heard)
  })
})

describe("ending notes where they fade", () => {
  it("ends a note where its level last stands at 30% of its loudest", () => {
    // Loud to 1.2 s, then a tail at a fifth of that to 1.6 s.
    const track = trackWith([], (seconds) => (seconds < 1.2 ? 0.5 : 0.1))
    assert.deepStrictEqual(rounded(endWhereFading([note(0.5, 1.6, 60)], track)), [[0.5, 1.2, 60]])
    // A note that holds its level is left alone, and none is cut shorter than 80 ms.
    assert.deepStrictEqual(rounded(endWhereFading([note(0.2, 1, 60)], track)), [[0.2, 1, 60]])
    assert.deepStrictEqual(rounded(endWhereFading([note(1.15, 1.6, 60)], track)), [[1.15, 1.23, 60]])
  })
})
