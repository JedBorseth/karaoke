import { assert, describe, it } from "@effect/vitest"
import type { ChartNote, LyricLine } from "@karaoke/api"
import type { AlignedLyrics, AlignedWord } from "../src/karaoke/align.ts"
import { chartOf } from "../src/karaoke/chart.ts"
import { BLANK, LABELS, type Letters } from "../src/karaoke/letters.ts"
import {
  inParentheses,
  notesOfSyllables,
  notesOutside,
  partsOf,
  type SungSyllable,
  startingWhereSung,
  syllablesSung
} from "../src/karaoke/syllableNotes.ts"
import type { PitchTrack } from "../src/karaoke/track.ts"

/** A track at 100 frames a second: each `[midi, seconds, rms]` a stretch (rms 0.2 unless given), NaN unvoiced. */
const trackOf = (parts: ReadonlyArray<readonly [number, number, number?]>): PitchTrack => {
  const midi: Array<number> = []
  const rms: Array<number> = []
  for (const [pitch, seconds, level] of parts) {
    for (let t = 0; t < Math.round(seconds * 100); t++) {
      midi.push(pitch)
      rms.push(level ?? (Number.isNaN(pitch) ? 0 : 0.2))
    }
  }
  return { frameRate: 100, midi: Float32Array.from(midi), rms: Float32Array.from(rms) }
}

const lyric = (startSeconds: number, text: string): LyricLine => ({ startSeconds, text, words: [] })

/** A word heard with its letters at `letterSeconds`. */
const heard = (...letterSeconds: ReadonlyArray<number>): AlignedWord => ({
  startSeconds: letterSeconds[0] ?? 0,
  endSeconds: (letterSeconds.at(-1) ?? 0) + 0.02,
  confidence: 1,
  letterSeconds
})

const alignedOf = (lines: ReadonlyArray<ReadonlyArray<AlignedWord | undefined> | undefined>): AlignedLyrics => ({
  offsetSeconds: 0,
  lines: lines.map((words) => (words === undefined ? undefined : { words, confidence: 1 }))
})

const startsOf = (sung: ReadonlyArray<SungSyllable>) => sung.map((syllable) => Number(syllable.startSeconds.toFixed(3)))

const rounded = (notes: ReadonlyArray<ChartNote>) =>
  notes.map((note) => [Number(note.startSeconds.toFixed(3)), Number(note.endSeconds.toFixed(3)), note.midi])

describe("when the syllables are sung", () => {
  it("starts a syllable after a silence where its voice starts, or at its vowel when that is heard sooner", () => {
    // "sat": the s from 1 s, the voice from 1.06 s.
    const track = trackOf([
      [Number.NaN, 1.06],
      [60, 0.5],
      [Number.NaN, 1]
    ])
    const at = (...letters: ReadonlyArray<number>) =>
      startsOf(syllablesSung([lyric(1, "sat")], alignedOf([[heard(...letters)]]), track))
    // The voice comes in between the s and the a: the note starts with it.
    assert.deepStrictEqual(at(1, 1.1, 1.3), [1.06])
    // The a is heard before the tracker finds the voice: the note starts at the a.
    assert.deepStrictEqual(at(1, 1.03, 1.3), [1.03])
    // No voice near: the letter's time is all there is.
    assert.deepStrictEqual(at(1.8, 1.85, 1.9), [1.8])
  })

  it("places a syllable sung straight on from the one before by its letters", () => {
    const track = trackOf([
      [Number.NaN, 0.5],
      [60, 3]
    ])
    const sung = syllablesSung(
      [lyric(1, "la oh taking")],
      alignedOf([[heard(1, 1.1), heard(1.5, 1.6), heard(2, 2.1, 2.3, 2.4, 2.44, 2.48)]]),
      track
    )
    assert.deepStrictEqual(
      startsOf(sung),
      [
        // A word that starts with a consonant: where the consonant is heard.
        1,
        // One that starts with a vowel is heard late.
        1.45,
        // "ta-king": the k is heard early and the i late, so between them.
        2, 2.35
      ]
    )
    assert.deepStrictEqual(
      sung.map((syllable) => [syllable.word, syllable.first]),
      [
        [0, true],
        [1, true],
        [2, true],
        [2, false]
      ]
    )
  })

  it("starts a syllable with no voice of its own where the voice before it dips: it was sung at that voice's end", () => {
    // "ha a now": the "a" is heard at 1.56 s, after the voice stopped at 1.5 s; the voice dips at 1.38 s.
    const track = trackOf([
      [Number.NaN, 1],
      [60, 0.38],
      [60, 0.01, 0.05],
      [60, 0.11],
      [Number.NaN, 0.3],
      [62, 0.4]
    ])
    const aligned = alignedOf([[heard(1, 1.05), heard(1.56), heard(1.8, 1.84, 1.9)]])
    assert.deepStrictEqual(startsOf(syllablesSung([lyric(1, "ha a now")], aligned, track)), [1, 1.38, 1.8])
    // No dip: it takes the last third of that voice.
    const even = trackOf([
      [Number.NaN, 1],
      [60, 0.5],
      [Number.NaN, 0.3],
      [62, 0.4]
    ])
    assert.deepStrictEqual(startsOf(syllablesSung([lyric(1, "ha a now")], aligned, even)), [1, 1.33, 1.8])
  })

  it("skips words that weren't heard, and marks those in parentheses", () => {
    assert.deepStrictEqual(inParentheses(["I", "(oh", "oh)", "know", "(yeah)"]), [false, true, true, false, true])
    const track = trackOf([[60, 4]])
    const sung = syllablesSung(
      [lyric(0, "go (ooh) on"), lyric(5, "not found")],
      alignedOf([[heard(1, 1.1), heard(2, 2.1, 2.2), undefined], undefined]),
      track
    )
    assert.deepStrictEqual(
      sung.map((syllable) => [syllable.line, syllable.word, syllable.backing]),
      [
        [0, 0, false],
        [0, 1, true]
      ]
    )
  })

  it("starts each word where its first syllable is sung", () => {
    const aligned = alignedOf([[heard(1, 1.1), heard(1.5, 1.6)], undefined])
    const moved = startingWhereSung(aligned, [
      { startSeconds: 1.02, line: 0, word: 0, first: true, backing: false },
      { startSeconds: 1.45, line: 0, word: 1, first: true, backing: false },
      { startSeconds: 1.7, line: 0, word: 1, first: false, backing: false }
    ])
    assert.deepStrictEqual(
      moved.lines[0]?.words.map((word) => word?.startSeconds),
      [1.02, 1.45]
    )
    assert.strictEqual(moved.lines[1], undefined)
    // The letters' own times stay.
    assert.deepStrictEqual(moved.lines[0]?.words[1]?.letterSeconds, [1.5, 1.6])
  })
})

describe("the pitches a syllable settles on", () => {
  const parts = (stretches: ReadonlyArray<readonly [number, number]>) => {
    const track = trackOf(stretches)
    return partsOf(track, 0, track.midi.length, 0).map((part) => [part.from, part.to, part.midi])
  }

  it("is one through vibrato", () => {
    const vibrato: Array<readonly [number, number]> = []
    for (let i = 0; i < 12; i++) vibrato.push([i % 2 === 0 ? 60.4 : 59.6, 0.08])
    const found = parts(vibrato)
    assert.strictEqual(found.length, 1)
    assert.closeTo(Number(found[0]?.[2]), 60, 0.41)
  })

  it("is two where the voice moves to a second pitch and holds it: a melisma", () => {
    assert.deepStrictEqual(
      parts([
        [62, 0.3],
        [60, 0.4]
      ]),
      [
        [0, 30, 62],
        [30, 70, 60]
      ]
    )
    // Up as well as down, when the first is held as long as a note.
    assert.deepStrictEqual(
      parts([
        [58, 0.3],
        [60, 0.5]
      ]),
      [
        [0, 30, 58],
        [30, 80, 60]
      ]
    )
  })

  it("takes a short step up into a longer note for the scoop into it", () => {
    assert.deepStrictEqual(
      parts([
        [58, 0.16],
        [60, 0.5]
      ]),
      [[0, 66, 60]]
    )
  })

  it("gives what is too short to be a note to the part beside it", () => {
    // A fall off the note, and a blip in the middle of it.
    assert.deepStrictEqual(
      parts([
        [60, 0.3],
        [63, 0.05],
        [60, 0.3],
        [57, 0.08]
      ]),
      [[0, 73, 60]]
    )
  })

  it("doesn't take the tracker's leap for a melisma", () => {
    assert.deepStrictEqual(
      parts([
        [60, 0.4],
        [72, 0.2]
      ]),
      [[0, 60, 60]]
    )
  })

  it("is none without a pitch", () => {
    assert.deepStrictEqual(parts([[Number.NaN, 0.5]]), [])
  })
})

describe("the syllables' notes", () => {
  const syllable = (startSeconds: number, line: number, word: number, backing = false): SungSyllable => ({
    startSeconds,
    line,
    word,
    first: true,
    backing
  })
  // Two syllables sung straight on, a rest, a whispered one, and a new line.
  const track = trackOf([
    [Number.NaN, 0.5],
    [60, 0.4],
    [62, 0.3],
    [Number.NaN, 0.8],
    [64, 0.3],
    [Number.NaN, 0.5]
  ])

  it("gives each syllable a note, to the next syllable or where its voice rests, at the pitch it holds", () => {
    const { notes, claimed } = notesOfSyllables(
      track,
      [syllable(0.5, 0, 0), syllable(0.9, 0, 1), syllable(1.6, 0, 2), syllable(2, 1, 0)],
      0
    )
    assert.deepStrictEqual(rounded(notes), [
      [0.5, 0.9, 60],
      [0.9, 1.2, 62],
      // No pitch to be heard: a short note, at the pitch of the note nearest it.
      [1.6, 1.8, 64],
      [2, 2.3, 64]
    ])
    // A line's syllables speak for the time from one to the next; its last, for its note.
    assert.deepStrictEqual(claimed, [
      [0.5, 1.8],
      [2, 2.3]
    ])
  })

  it("gives a syllable carried over two pitches two notes", () => {
    const { notes } = notesOfSyllables(track, [syllable(0.5, 0, 0), syllable(2, 1, 0)], 0)
    assert.deepStrictEqual(rounded(notes), [
      [0.5, 0.9, 60],
      [0.9, 1.2, 62],
      [2, 2.3, 64]
    ])
  })

  it("leaves backing vocals, and the time around them, to the notes heard", () => {
    const { notes, claimed } = notesOfSyllables(
      track,
      [syllable(0.5, 0, 0), syllable(0.9, 0, 1, true), syllable(2, 0, 2)],
      0
    )
    // The lead's syllable runs on over the backing word, which gets no note of its own.
    assert.deepStrictEqual(
      rounded(notes).map(([start]) => start),
      [0.5, 0.9, 2]
    )
    // Past its note, what is sung before the next word that was heard isn't the lead's to speak for.
    assert.deepStrictEqual(claimed, [
      [0.5, 1.2],
      [2, 2.3]
    ])
  })

  it("keeps the notes heard outside the syllables' time, when enough of one is left", () => {
    const note = (startSeconds: number, endSeconds: number, midi: number): ChartNote => ({
      startSeconds,
      endSeconds,
      midi
    })
    assert.deepStrictEqual(
      notesOutside(
        [note(0, 1, 60), note(1.1, 1.5, 62), note(2, 2.4, 64), note(3, 3.5, 65)],
        [
          [0.3, 0.6],
          [1.2, 2.3]
        ]
      ),
      // Before and after the first span; the 0.1 s either side of the second is too little.
      [note(0, 0.3, 60), note(0.6, 1, 60), note(3, 3.5, 65)]
    )
  })
})

describe("the chart of a song whose lyrics were lined up", () => {
  const width = LABELS.length
  const labelOf = new Map<string, number>(LABELS.map((label, i) => [label, i]))
  /** Letters as the model would hear them: each `[seconds, letter]` a spike, blank elsewhere. */
  const hear = (seconds: number, spikes: ReadonlyArray<readonly [number, string]>): Letters => {
    const frames = Math.round(seconds * 50)
    const logProbs = new Float32Array(frames * width).fill(Math.log(0.01 / (width - 1)))
    const spike = new Int32Array(frames).fill(BLANK)
    for (const [at, letter] of spikes) spike[Math.round(at * 50)] = labelOf.get(letter.toUpperCase()) ?? BLANK
    for (let t = 0; t < frames; t++) logProbs[t * width + (spike[t] ?? BLANK)] = Math.log(0.99)
    return { frameRate: 50, frames, logProbs }
  }

  it("has a note a syllable, where the pitch track alone hears one note", () => {
    // "hello there": "hel-lo" on one pitch without a break, then "there" a third up.
    const track = trackOf([
      [Number.NaN, 1],
      [60, 0.8],
      [64, 0.5],
      [Number.NaN, 1]
    ])
    const lines = [lyric(1, "hello there")]
    const letters = hear(3.3, [
      [1, "h"],
      [1.04, "e"],
      [1.36, "l"],
      [1.4, "l"],
      [1.44, "o"],
      [1.7, "|"],
      [1.8, "t"],
      [1.82, "h"],
      [1.86, "e"],
      [1.9, "r"],
      [1.94, "e"]
    ])
    const chart = chartOf(track, lines, letters)
    assert.deepStrictEqual(rounded(chart.notes), [
      [1, 1.42, 60],
      [1.42, 1.8, 60],
      [1.8, 2.3, 64]
    ])
    assert.deepStrictEqual(
      chart.lines[0]?.words.map((word) => [word.text, Number(word.startSeconds.toFixed(3))]),
      [
        ["hello", 1],
        ["there", 1.8]
      ]
    )
    assert.deepStrictEqual([chart.lines[0]?.firstNote, chart.lines[0]?.noteCount], [0, 3])
    // Without the letters the notes are the pitch track's: one for "hello".
    assert.deepStrictEqual(
      rounded(chartOf(track, null).notes).map(([start]) => start),
      [1, 1.8]
    )
  })

  it("keeps the notes heard where no line was found", () => {
    // Singing before the line the lyrics have: an ad-lib.
    const track = trackOf([
      [Number.NaN, 0.5],
      [67, 0.6],
      [Number.NaN, 0.9],
      [60, 0.5],
      [Number.NaN, 1]
    ])
    const letters = hear(3.5, [
      [2, "g"],
      [2.04, "o"]
    ])
    const chart = chartOf(track, [lyric(2, "go")], letters)
    assert.deepStrictEqual(rounded(chart.notes), [
      [0.5, 1.1, 67],
      [2, 2.5, 60]
    ])
  })
})
