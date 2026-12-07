// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)
//
// The fixture chart and the tests named after the Rust scorer's are ported
// from its tests; the rest are new.

import { describe, expect, test } from "vitest"
import { type Chart, transposeSemitones } from "../src/chart.ts"
import { makeBatch } from "../src/listen.ts"
import { creditFor, Scorer, wordFor } from "../src/scoring.ts"

const note = (start: number, end: number, midi: number) => ({ startSeconds: start, endSeconds: end, midi })
const word = (start: number, end: number, text: string) => ({
  startSeconds: start,
  endSeconds: end,
  text
})

/** Ten seconds of alternating notes, the last one golden. */
const chart = (): Chart => ({
  tuning: 0,
  low: 57,
  high: 69,
  notes: Array.from({ length: 10 }, (_, i) => {
    const start = 10 + i
    return note(start, start + (i === 9 ? 1.5 : 0.8), i % 2 === 0 ? 60 : 64)
  }),
  lines: [
    { startSeconds: 10, endSeconds: 14.8, words: [word(10, 14.8, "la")] },
    { startSeconds: 15, endSeconds: 20.5, words: [word(15, 20.5, "la")] }
  ]
})

/**
 * The chart sung from `from` to `to`, `shift` semitones off, heard `delay`
 * seconds late, in batches of three readings as the mic sends them.
 */
const sing = (scorer: Scorer, sung: Chart, from: number, to: number, shift: number, delay: number) => {
  let at = from
  while (at < to) {
    const batch = [0, 1, 2].map((k) => {
      const sungAt = at + k * 0.03
      const pitch = sung.notes.find((n) => n.startSeconds <= sungAt && sungAt < n.endSeconds)?.midi
      return [(2 - k) * 30, pitch === undefined ? null : pitch + shift] as const
    })
    scorer.hear(at + 0.06 + delay, batch)
    at += 0.09
  }
}

describe("the scorer", () => {
  test("singing every note on pitch scores nearly all", () => {
    const scorer = new Scorer(chart())
    sing(scorer, chart(), 9.0, 21.0, 0, 0.2)
    expect(scorer.score()).toBeGreaterThan(9500)
    expect(scorer.sang()).toBe(true)
    expect(scorer.summary()).toEqual({ score: scorer.score(), word: "Superstar", perfectLines: 0, lines: 2 })
    expect(scorer.noteHit(9)).toBeGreaterThan(0.95)
  })

  test("an octave down counts, and a tritone off does not", () => {
    const low = new Scorer(chart())
    sing(low, chart(), 9.0, 21.0, -12, 0.2)
    expect(low.score()).toBeGreaterThan(9500)

    // A tritone off is as far as can be: what little it earns comes from
    // the lag fitting it near the other notes.
    const off = new Scorer(chart())
    sing(off, chart(), 9.0, 21.0, 6, 0.2)
    expect(off.score()).toBeLessThan(2000)
  })

  test("in tune scores high, a little off less, and out of tune hardly at all", () => {
    const scoreSung = (shift: number) => {
      const scorer = new Scorer(chart())
      sing(scorer, chart(), 9.0, 21.0, shift, 0.2)
      return scorer.score()
    }
    // A little flat or sharp is still in tune.
    expect(scoreSung(-0.3)).toBeGreaterThan(9500)
    expect(scoreSung(0.3)).toBeGreaterThan(9500)
    // A quarter tone off is clearly worse than in tune, but not nothing.
    expect(scoreSung(0.5)).toBeLessThan(9500)
    expect(scoreSung(0.5)).toBeGreaterThan(6000)
    // A semitone or more off is out of tune, and scores next to nothing.
    expect(scoreSung(1)).toBeLessThan(1000)
    expect(scoreSung(-1)).toBeLessThan(1000)
    expect(scoreSung(1.5)).toBeLessThan(1000)
    expect(scoreSung(2)).toBeLessThan(1000)
  })

  test("credit falls from full in tune to nothing a semitone off", () => {
    expect(creditFor(60.2, 60)).toBe(1)
    expect(creditFor(48.3, 60)).toBe(1)
    expect(creditFor(60.675, 60)).toBeCloseTo(0.5)
    expect(creditFor(59, 60)).toBe(0)
    expect(creditFor(66, 60)).toBe(0)
  })

  test("an octave up counts too", () => {
    const high = new Scorer(chart())
    sing(high, chart(), 9.0, 21.0, 12, 0.2)
    expect(high.score()).toBeGreaterThan(9500)
  })

  test("finds the lag the singing arrives with", () => {
    const scorer = new Scorer(chart())
    expect(scorer.lagSeconds).toBe(0.2)
    sing(scorer, chart(), 9.0, 21.0, 0, 0.46)
    expect(Math.abs(scorer.lagSeconds - 0.46)).toBeLessThanOrEqual(0.03)
    expect(scorer.score()).toBeGreaterThan(9000)
  })

  test("half the song scores about half, and silence nothing", () => {
    const half = new Scorer(chart())
    sing(half, chart(), 9.0, 15.0, 0, 0.2)
    expect(half.score()).toBeGreaterThan(3000)
    expect(half.score()).toBeLessThan(5500)

    const quiet = new Scorer(chart())
    expect(quiet.score()).toBe(0)
    expect(quiet.sang()).toBe(false)
  })

  test("a singer who only breathed is heard, but not scored", () => {
    const scorer = new Scorer(chart())
    // Five seconds of readings, none with a pitch, as a mic in a quiet room gives.
    for (let at = 10; at < 15; at += 0.1) {
      scorer.hear(at, [
        [60, null],
        [30, null],
        [0, null]
      ])
    }
    expect(scorer.score()).toBe(0)
    expect(scorer.sang()).toBe(false)
    expect(scorer.sungAt(15)).toBeUndefined()
    expect(scorer.rating(16)).toBeUndefined()
    expect(scorer.summary()).toEqual({ score: 0, word: "Brave effort", perfectLines: 0, lines: 2 })
  })

  test("a key change scores singing in the new key and rejects singing in the old key", () => {
    const original = chart()
    const shifted = transposeSemitones(original, 3)

    const straight = new Scorer(original)
    sing(straight, original, 9.0, 21.0, 0, 0.2)

    const viaChart = new Scorer(shifted)
    sing(viaChart, shifted, 9.0, 21.0, 0, 0.2)
    expect(viaChart.score()).toBe(straight.score())
    expect(viaChart.noteHit(9)).toBe(straight.noteHit(9))

    const viaOption = new Scorer(original, { transposeSemitones: 3 })
    sing(viaOption, shifted, 9.0, 21.0, 0, 0.2)
    expect(viaOption.score()).toBe(straight.score())

    // Singing the un-transposed melody against a +3 semitone key change misses the notes.
    const wrongKey = new Scorer(shifted)
    sing(wrongKey, original, 9.0, 21.0, 0, 0.2)
    expect(wrongKey.score()).toBeLessThan(2000)
  })

  test("accepts 3-tuple MicSamples from makeBatch directly", () => {
    const batch = makeBatch()
    batch.add({ midi: 60, level: 0.6 }, 10_200)
    batch.add({ midi: 60, level: 0.6 }, 10_230)
    const scorer = new Scorer(chart())
    scorer.hear(10.5, batch.take(10_500))
    expect(scorer.noteHit(0)).toBeGreaterThan(0)
  })

  test("rates each line once after it ends", () => {
    const scorer = new Scorer(chart())
    sing(scorer, chart(), 9.0, 15.0, 0, 0.2)
    expect(scorer.rating(14.9)).toBeUndefined()
    expect(scorer.rating(15.2)).toBe("Perfect!")
    expect(scorer.rating(16.0)).toBe("Perfect!")
    expect(scorer.rating(17.0)).toBeUndefined()
    // The second line wasn't sung: no rating for it.
    expect(scorer.rating(21.0)).toBeUndefined()
    expect(scorer.rating(22.0)).toBeUndefined()
    expect(scorer.summary().perfectLines).toBe(1)
  })

  test("gives Great, Good, and Keep going line ratings by share earned", () => {
    // 4 of 5 notes in line 1 (~80%) => Great
    const great = new Scorer(chart())
    sing(great, chart(), 10.0, 13.8, 0, 0.2)
    expect(great.rating(15.2)).toBe("Great")

    // 60 cents off (about 0.62 credit per reading, so ~62% of each note) => Good
    const good = new Scorer(chart())
    sing(good, chart(), 9.0, 15.0, 0.6, 0.2)
    expect(good.rating(15.2)).toBe("Good")

    // Only 1 of 5 notes in line 1 (~20%, >= 5 readings) => Keep going
    const keepGoing = new Scorer(chart())
    sing(keepGoing, chart(), 10.0, 10.8, 0, 0.2)
    expect(keepGoing.rating(15.2)).toBe("Keep going")

    // The whole line sung a semitone off => Keep going, not silence
    const sour = new Scorer(chart())
    sing(sour, chart(), 9.0, 15.0, 1, 0.2)
    expect(sour.rating(15.2)).toBe("Keep going")
  })

  test("shows the sung pitch for a moment", () => {
    const scorer = new Scorer(chart())
    scorer.hear(10.5, [[0, 60.2]])
    expect(scorer.sungAt(10.4)).toBe(60.2)
    expect(scorer.sungAt(11.5)).toBeUndefined()
    expect(scorer.noteNear(10.5)).toBe(60)
    expect(scorer.noteNear(10.95)).toBe(64)
    expect(new Scorer(chart()).sungAt(10)).toBeUndefined()
  })

  test("names the score", () => {
    expect(wordFor(9000)).toBe("Superstar")
    expect(wordFor(8999)).toBe("Rock star")
    expect(wordFor(7500)).toBe("Rock star")
    expect(wordFor(6000)).toBe("Natural")
    expect(wordFor(4000)).toBe("Getting there")
    expect(wordFor(3999)).toBe("Brave effort")
  })

  test("a chart with nothing to sing cannot be scored", () => {
    const scorer = new Scorer({ tuning: 0, low: 60, high: 60, notes: [], lines: [] })
    scorer.hear(10, [[0, 60]])
    expect(scorer.score()).toBe(0)
    expect(scorer.noteHit(0)).toBe(0)
    expect(scorer.noteNear(10)).toBeUndefined()
    expect(scorer.summary()).toEqual({ score: 0, word: "Brave effort", perfectLines: 0, lines: 0 })
  })

  test("keeps every reading of a long song, to score again when the lag moves", () => {
    const long: Chart = {
      tuning: 0,
      low: 60,
      high: 64,
      notes: Array.from({ length: 120 }, (_, i) => note(i, i + 0.8, i % 2 === 0 ? 60 : 64)),
      lines: []
    }
    const scorer = new Scorer(long)
    // Two minutes of singing (> 3000 voiced readings, growing the typed-array
    // buffers past their initial 1024 capacity) arriving 0.46 s late.
    sing(scorer, long, 0, 121, 0, 0.46)
    expect(Math.abs(scorer.lagSeconds - 0.46)).toBeLessThanOrEqual(0.03)
    expect(scorer.score()).toBeGreaterThan(9500)
  })
})
