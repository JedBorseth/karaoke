import { assert, describe, it } from "@effect/vitest"
import type { ChartNote } from "@karaoke/api"
import {
  applyFit,
  type Fit,
  fitFrom,
  fitHuman,
  fitReport,
  type Human,
  type HumanNote,
  matchNotes,
  moreScores,
  readUltrastar,
  scoreNotes,
  scoreWords,
  singScore,
  tally,
  type Vocals,
  whyOf
} from "../scripts/humanChart.ts"

/*
 * The yardstick's own tests (`scripts/chart-vs-human.ts`): reading a chart,
 * lining it up with a copy of the song, and scoring. Every chart here is made
 * up: no real song's notes or words.
 */

const FRAME_RATE = 62.5

/** A made-up tune that never repeats: phrases of notes with rests between, from a seed. */
const tune = (seed: number, seconds: number): Array<HumanNote> => {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
  const notes: Array<HumanNote> = []
  let at = 1
  while (at < seconds - 3) {
    const inPhrase = 5 + Math.floor(random() * 4)
    for (let k = 0; k < inPhrase && at < seconds - 3; k++) {
      const length = 0.2 + random() * 0.4
      notes.push({ startSeconds: at, endSeconds: at + length, midi: 55 + Math.floor(random() * 13), text: "la" })
      at += length + (random() < 0.3 ? 0.1 : 0)
    }
    at += 0.6 + random() * 1.5
  }
  return notes
}

/** The pitch track of someone singing `notes` exactly. */
const sing = (notes: ReadonlyArray<ChartNote>, seconds: number): Vocals => {
  const midi = new Float32Array(Math.round(seconds * FRAME_RATE)).fill(Number.NaN)
  for (const note of notes) {
    for (let t = Math.ceil(note.startSeconds * FRAME_RATE); t < note.endSeconds * FRAME_RATE; t++) midi[t] = note.midi
  }
  return { frameRate: FRAME_RATE, midi }
}

const chartOf = (notes: ReadonlyArray<HumanNote>): Human => ({
  notes: [...notes],
  words: [],
  beatSeconds: 0.05,
  header: new Map()
})

const moved = (note: HumanNote, by: number, pitch = 0): HumanNote => ({
  ...note,
  startSeconds: note.startSeconds + by,
  endSeconds: note.endSeconds + by,
  midi: note.midi + pitch
})

/** How many fitted notes start within 30 ms of a note of the tune at their pitch, each note of the tune once. */
const landed = (fitted: ReadonlyArray<ChartNote>, truth: ReadonlyArray<ChartNote>): number => {
  const taken = new Set<number>()
  let count = 0
  for (const note of fitted) {
    const index = truth.findIndex(
      (other, k) =>
        !taken.has(k) && Math.abs(other.startSeconds - note.startSeconds) <= 0.03 && other.midi === note.midi
    )
    if (index !== -1) {
      taken.add(index)
      count++
    }
  }
  return count
}

const SECONDS = 150
const truth = tune(7, SECONDS)
const vocals = sing(truth, SECONDS)

describe("readUltrastar", () => {
  const chart = [
    "#TITLE:Made Up",
    "#BPM:150",
    "#GAP:2000",
    ": 0 4 0 Hel",
    ": 4 4 2 lo ",
    "* 10 6 4 there",
    "- 18",
    "F 20 4 0 spo",
    "F 24 4 0 ken",
    ": 30 5 -3  now~",
    ": 35 2 -1 ~",
    "E",
    ": 99 4 0 never"
  ].join("\r\n")

  it("reads notes in seconds and MIDI pitches, on the chart's grid", () => {
    const human = readUltrastar(chart)
    // 150 BPM is 600 quarter-beats a minute: 0.1 s a beat.
    assert.closeTo(human.beatSeconds, 0.1, 1e-9)
    assert.deepStrictEqual(
      human.notes.map((note) => [
        Number(note.startSeconds.toFixed(3)),
        Number(note.endSeconds.toFixed(3)),
        note.midi,
        note.text
      ]),
      [
        [2, 2.4, 60, "Hel"],
        [2.4, 2.8, 62, "lo"],
        [3, 3.6, 64, "there"],
        [5, 5.5, 57, "now~"],
        [5.5, 5.7, 59, "~"]
      ]
    )
  })

  it("joins syllables into words, keeps the words of notes without a pitch, and stops at E", () => {
    const human = readUltrastar(chart)
    assert.deepStrictEqual(
      human.words.map((word) => [word.text, Number(word.start.toFixed(3))]),
      [
        ["Hello", 2],
        ["there", 3],
        ["spoken", 4],
        ["now", 5]
      ]
    )
  })

  it("adds up the line breaks of a relative chart, and reads a decimal comma", () => {
    const human = readUltrastar(
      [
        "#BPM:150,0",
        "#GAP:1000",
        "#RELATIVE:yes",
        ": 0 2 0 one",
        "- 10 10",
        ": 0 2 0 two",
        "- 8 8",
        ": 2 2 0 three"
      ].join("\n")
    )
    assert.deepStrictEqual(
      human.notes.map((note) => Number(note.startSeconds.toFixed(3))),
      [1, 2, 3]
    )
  })

  it("reads the first singer of a duet only", () => {
    const human = readUltrastar(["#BPM:150", "P1", ": 0 2 0 mine", "P2", ": 0 2 5 yours", ": 4 2 5 too"].join("\n"))
    assert.deepStrictEqual(
      human.notes.map((note) => note.text),
      ["mine"]
    )
  })
})

describe("fitHuman", () => {
  it("finds an offset far outside a few seconds, to a hundredth", () => {
    const human = chartOf(truth.map((note) => moved(note, 43.21)))
    const fit = fitHuman(human, vocals)
    assert.strictEqual(fit.segments.length, 1)
    assert.strictEqual(fit.transpose, 0)
    assert.closeTo(fit.segments[0]?.startShift ?? 0, -43.21, 0.015)
    assert.closeTo(fit.segments[0]?.endShift ?? 0, -43.21, 0.015)
    assert.strictEqual(landed(applyFit(human, fit).notes, truth), truth.length)
  })

  it("follows a copy that runs a little slower", () => {
    const human = chartOf(
      truth.map((note) => ({
        ...note,
        startSeconds: note.startSeconds * 1.003 + 2,
        endSeconds: note.endSeconds * 1.003 + 2
      }))
    )
    const fit = fitHuman(human, vocals)
    assert.strictEqual(fit.segments.length, 1)
    // 0.3% of 150 s: the shift drifts by about 0.45 s.
    assert.closeTo((fit.segments[0]?.startShift ?? 0) - (fit.segments[0]?.endShift ?? 0), 0.003 * (SECONDS - 5), 0.05)
    assert.isAtLeast(landed(applyFit(human, fit).notes, truth), truth.length - 2)
  })

  it("moves a chart in another key and octave onto the vocals", () => {
    const human = chartOf(truth.map((note) => moved(note, -5, 3 - 24)))
    const fit = fitHuman(human, vocals)
    assert.strictEqual(fit.transpose, 21)
    assert.strictEqual(landed(applyFit(human, fit).notes, truth), truth.length)
  })

  it("keeps the chart's own key when another fits only a little better", () => {
    // Sung a semitone flat throughout half the notes: the chart's key still agrees with the other half.
    const flat = truth.map((note, index) => (index % 2 === 0 ? { ...note, midi: note.midi - 1.2 } : note))
    const fit = fitHuman(chartOf(truth), sing(flat, SECONDS))
    assert.strictEqual(fit.transpose, 0)
  })

  it("leaves out a section their copy has and ours lacks", () => {
    const at = truth.find((note) => note.startSeconds > 90)?.startSeconds ?? 90
    const again = truth.filter((note) => note.startSeconds >= at - 12 && note.startSeconds < at)
    // Their copy plays the 12 s before `at` twice.
    const human = chartOf([
      ...truth.filter((note) => note.startSeconds < at),
      ...again.map((note) => moved(note, 12)),
      ...truth.filter((note) => note.startSeconds >= at).map((note) => moved(note, 12))
    ])
    const fit = fitHuman(human, vocals)
    assert.strictEqual(fit.segments.length, 2)
    assert.closeTo((fit.segments[1]?.startShift ?? 0) - (fit.segments[0]?.endShift ?? 0), -12, 0.03)
    const fitted = applyFit(human, fit)
    assert.closeTo(fitted.dropped, again.length, 2)
    // What is kept lands on the tune, each of its notes once.
    assert.strictEqual(landed(fitted.notes, truth), fitted.notes.length)
    assert.isAtLeast(fitted.notes.length, truth.length - 2)
  })

  it("steps over a section our copy has and theirs lacks, and judges none of our notes there", () => {
    const from = truth.find((note) => note.startSeconds > 60)?.startSeconds ?? 60
    const human = chartOf([
      ...truth.filter((note) => note.startSeconds < from),
      ...truth.filter((note) => note.startSeconds >= from + 20).map((note) => moved(note, -20))
    ])
    const fit = fitHuman(human, vocals)
    assert.strictEqual(fit.segments.length, 2)
    assert.closeTo((fit.segments[1]?.startShift ?? 0) - (fit.segments[0]?.endShift ?? 0), 20, 0.03)
    const fitted = applyFit(human, fit)
    assert.strictEqual(fitted.dropped, 0)
    assert.strictEqual(landed(fitted.notes, truth), human.notes.length)
    const inGap = truth.filter((note) => note.startSeconds > from + 3 && note.endSeconds < from + 17)
    assert.isAbove(inGap.length, 5)
    assert.isFalse(inGap.some(fitted.judged))
    assert.isTrue(truth.filter((note) => note.startSeconds < from - 2).every(fitted.judged))
  })

  it("leaves out notes that would land after our copy ends", () => {
    const short = sing(truth, 100)
    const fit = fitHuman(chartOf(truth), short)
    const fitted = applyFit(chartOf(truth), fit)
    assert.strictEqual(fitted.dropped, truth.filter((note) => note.startSeconds >= 100).length)
    assert.isBelow(fitted.notes.at(-1)?.startSeconds ?? 0, 100)
  })

  it("takes a tune that repeats as one piece, not as edits", () => {
    const phrase = tune(11, 12).map((note) => moved(note, -1))
    const looped = Array.from({ length: 10 }, (_, k) => phrase.map((note) => moved(note, 1 + k * 12))).flat()
    // The singer drops out of two of the repeats: nothing to agree with there, and every repeat looks like it.
    const heard = looped.filter((note) => !(note.startSeconds > 37 && note.startSeconds < 61))
    const fit = fitHuman(chartOf(looped.map((note) => moved(note, 4))), sing(heard, 125))
    assert.strictEqual(fit.segments.length, 1)
    assert.closeTo(fit.segments[0]?.startShift ?? 0, -4, 0.015)
  })

  it("does not depend on which of several equally good shifts comes first", () => {
    // Their notes are cut 80 ms short at the end: any shift from 0 to +80 ms agrees fully. The middle is taken.
    const human = chartOf(truth.map((note) => ({ ...moved(note, 10), endSeconds: note.endSeconds + 10 - 0.08 })))
    const fit = fitHuman(human, vocals)
    assert.closeTo(fit.segments[0]?.startShift ?? 0, -10 + 0.04, 0.015)
  })
})

describe("fitFrom and applyFit", () => {
  const human: Human = {
    notes: [
      { startSeconds: 10, endSeconds: 11, midi: 5, text: "a" },
      { startSeconds: 60, endSeconds: 61, midi: 7, text: "b" },
      { startSeconds: 109, endSeconds: 110, midi: 9, text: "c" }
    ],
    words: [
      { text: "before", start: 5, end: 6, line: 0 },
      { text: "a", start: 10, end: 11, line: 0 },
      { text: "c", start: 109, end: 110, line: 1 }
    ],
    beatSeconds: 0.05,
    header: new Map()
  }

  it("reads a fit kept before segments as one segment with a drift", () => {
    const fit = fitFrom({ startShift: 1, endShift: 2, octave: 60 }, human)
    const fitted = applyFit(human, fit)
    assert.deepStrictEqual(
      fitted.notes.map((note) => [note.startSeconds, note.midi]),
      [
        [11, 65],
        [60 + 1.5, 67],
        [109 + 1.99, 69]
      ]
    )
    // A word before the first note is carried along the same line.
    assert.closeTo(fitted.words[0]?.start ?? 0, 5 + 0.95, 1e-9)
    // Our notes count from a second before the chart's first to a second after its last.
    const note = (startSeconds: number): ChartNote => ({ startSeconds, endSeconds: startSeconds + 0.5, midi: 60 })
    assert.isTrue(fitted.judged(note(10.2)))
    assert.isFalse(fitted.judged(note(9)))
    assert.isTrue(fitted.judged(note(112.5)))
    assert.isFalse(fitted.judged(note(113.5)))
  })

  it("drops notes and words that lie in an edit, and keeps a new fit as it is", () => {
    const fit: Fit = {
      version: 2,
      transpose: 0,
      segments: [
        { from: 10, to: 11, startShift: 0, endShift: 0 },
        { from: 109, to: 110, startShift: -30, endShift: -30 }
      ]
    }
    assert.strictEqual(fitFrom(fit, human), fit)
    const fitted = applyFit(human, fit)
    assert.strictEqual(fitted.dropped, 1)
    assert.deepStrictEqual(
      fitted.notes.map((note) => note.startSeconds),
      [10, 79]
    )
    assert.deepStrictEqual(
      fitted.words.map((word) => word.start),
      [5, 10, 79]
    )
  })
})

describe("fitReport", () => {
  it("says how much of the chart the vocals agree with, and where the voice starts against the notes", () => {
    // Their notes start 48 ms (three frames) after the voice does.
    const human = chartOf(truth.map((note) => ({ ...note, startSeconds: note.startSeconds + 0.048 })))
    const fit: Fit = { version: 2, transpose: 0, segments: [{ from: 0, to: SECONDS, startShift: 0, endShift: 0 }] }
    const report = fitReport(human, fit, vocals)
    assert.isAbove(report.agree, 0.95)
    assert.closeTo(report.sameOctave, 1, 1e-9)
    assert.isAbove(report.onsets, 10)
    assert.closeTo(report.onsetMs, -48, 17)
    assert.closeTo(report.endMs, 0, 17)
    assert.isTrue(report.windows.every((window) => window.agree > 0.9))
  })
})

const note = (startSeconds: number, endSeconds: number, midi: number): ChartNote => ({ startSeconds, endSeconds, midi })

describe("scoring", () => {
  const theirs = [note(1, 1.5, 60), note(2, 2.5, 62), note(3, 3.5, 64), note(4, 4.5, 65)]

  it("matches notes one to one, by start and pitch", () => {
    // Two of ours near their first note: only one can have it. Their third is at another pitch, their fourth late.
    const ours = [
      note(0.95, 1.2, 60),
      note(1.05, 1.5, 60),
      note(2.08, 2.5, 62.9),
      note(3, 3.5, 67),
      note(4.15, 4.5, 65)
    ]
    const matching = matchNotes(ours, theirs)
    assert.strictEqual(matching.hits, 2)
    assert.deepStrictEqual([...matching.ofOurs], [0, -1, 1, -1, -1])
    assert.deepStrictEqual([...matching.ofTheirs], [0, 2, -1, -1])
    assert.strictEqual(matchNotes(ours, theirs, 0.2).hits, 3)
  })

  it("scores the old columns", () => {
    const ours = [note(1, 1.5, 60), note(2.05, 2.5, 62), note(3, 3.25, 67), note(6, 7, 60)]
    const scores = scoreNotes(ours, theirs, 800)
    assert.strictEqual(scores.notes, 4)
    assert.strictEqual(scores.P, "50.0")
    assert.strictEqual(scores.R, "50.0")
    assert.strictEqual(scores.F1, "50.0")
    // Their 2 s of notes: we cover 0.5 + 0.45 + 0.25; all of it in tune but the 0.25.
    assert.strictEqual(scores.covered, "60.0")
    assert.strictEqual(scores.pitch, "79.2")
    // Our 2.2 s of notes: the last second has nothing of theirs under it.
    assert.strictEqual(scores.extra, "45.5")
  })

  it("scores a chart against itself in full, an octave away in full only with octaves aside", () => {
    const same = moreScores(theirs, theirs)
    assert.strictEqual(same["F1 50"], "100.0")
    assert.strictEqual(same["F1 len"], "100.0")
    assert.strictEqual(same["game F"], "100.0")
    const octave = theirs.map((one) => ({ ...one, midi: one.midi + 12 }))
    assert.strictEqual(scoreNotes(octave, theirs, 800).F1, "0.0")
    const more = moreScores(octave, theirs)
    assert.strictEqual(more["F1 oct"], "100.0")
    // The app scores a singer in any octave.
    assert.strictEqual(more["game F"], "100.0")
  })

  it("counts a note's end only where asked", () => {
    const short = theirs.map((one) => ({ ...one, endSeconds: one.startSeconds + 0.2 }))
    assert.strictEqual(scoreNotes(short, theirs, 800).F1, "100.0")
    assert.strictEqual(moreScores(short, theirs)["F1 len"], "0.0")
  })

  it("gives a singer of one chart the points of the other's notes they sing", () => {
    assert.closeTo(singScore(theirs, theirs), 1, 0.01)
    // Half the notes on screen are never sung.
    const twice = [
      ...theirs,
      ...theirs.map((one) => ({ ...one, startSeconds: one.startSeconds + 10, endSeconds: one.endSeconds + 10 }))
    ]
    assert.closeTo(singScore(twice, theirs), 0.5, 0.02)
    assert.closeTo(singScore(theirs, twice), 1, 0.01)
    // A semitone and a half out scores nothing.
    assert.strictEqual(
      singScore(
        theirs,
        theirs.map((one) => ({ ...one, midi: one.midi + 1.5 }))
      ),
      0
    )
  })

  it("scores words by spelling, in order", () => {
    const scores = scoreWords(
      [
        { text: "One", start: 1.05 },
        { text: "two,", start: 2.2 },
        { text: "four", start: 4 }
      ],
      [
        { text: "one", start: 1 },
        { text: "two", start: 2 },
        { text: "three", start: 3 },
        { text: "four", start: 4.5 }
      ]
    )
    assert.strictEqual(scores["words ±0.15"], "25.0")
    assert.strictEqual(scores["words ±0.3"], "50.0")
    assert.strictEqual(scores["word gap"], 200)
    assert.strictEqual(scores.wordBiasMs, 50)
  })
})

describe("whyOf", () => {
  it("names the cause of each miss, from both sides", () => {
    const theirs = [
      note(1, 1.5, 60), // hit
      note(2, 2.5, 60), // ours starts 180 ms late
      note(3, 3.5, 60), // ours an octave up
      note(4, 4.5, 60), // ours two semitones up
      note(5, 5.5, 60), // ours a fifth up
      note(6, 6.4, 60), // hit, and held through their next
      note(6.4, 6.8, 60), // inside ours, same pitch
      note(7.3, 7.7, 64), // inside ours, other pitch
      note(9, 9.5, 60) // nothing of ours
    ]
    const ours = [
      note(1.02, 1.5, 60),
      note(2.18, 2.5, 60),
      note(3, 3.5, 72),
      note(4, 4.5, 62),
      note(5, 5.5, 67),
      note(6, 6.8, 60),
      note(7, 7.7, 60), // a note of ours their second starts inside
      note(8, 8.3, 60) // where their chart is silent
    ]
    const why = whyOf(ours, theirs)
    assert.deepStrictEqual(why.theirs, [
      "hit",
      "ours late",
      "pitch: octave",
      "pitch: 1-2",
      "pitch: more",
      "hit",
      "inside, same pitch",
      "inside, other pitch",
      "nothing there"
    ])
    assert.deepStrictEqual(why.ours, [
      "hit",
      "ours late",
      "pitch: octave",
      "pitch: 1-2",
      "pitch: more",
      "hit",
      "other",
      "nothing there"
    ])
    assert.strictEqual(why.offMs, 180)
    assert.strictEqual(why.hitMs, 20)
    assert.strictEqual(tally(why.theirs).hit, 2)
    assert.strictEqual(tally(why.ours)["nothing there"], 1)
  })

  it("tells a note of theirs we cut in two from a wobble we made a note of", () => {
    const theirs = [note(1, 2, 60), note(3, 4, 60)]
    const ours = [note(1, 1.5, 60), note(1.5, 2, 60), note(3, 3.4, 60), note(3.4, 3.6, 62.5), note(3.6, 4, 60)]
    assert.deepStrictEqual(whyOf(ours, theirs).ours, [
      "hit",
      "inside, same pitch",
      "hit",
      "inside, other pitch",
      "inside, same pitch"
    ])
  })
})
