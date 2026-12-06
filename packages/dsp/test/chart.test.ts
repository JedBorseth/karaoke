import { describe, expect, test } from "vitest"
import { type Chart, isGolden, textOf, transposeSemitones } from "../src/chart.ts"

const chart: Chart = {
  tuning: -0.3,
  low: 55.5,
  high: 79.2,
  notes: [
    { startSeconds: 1, endSeconds: 2, midi: 57.4 },
    { startSeconds: 2, endSeconds: 3.5, midi: 81.1 }
  ],
  lines: [{ startSeconds: 1, endSeconds: 3.5, words: [{ startSeconds: 1, endSeconds: 3.5, text: "la" }] }]
}

describe("a key change", () => {
  test("moves every note and the song's range by the semitones asked", () => {
    const up = transposeSemitones(chart, 3)
    expect(up.notes.map((note) => note.midi)).toEqual([60.4, 84.1])
    expect(up.low).toBe(58.5)
    expect(up.high).toBe(82.2)
    expect(up.tuning).toBe(chart.tuning)
    const down = transposeSemitones(chart, -6)
    expect(down.notes.map((note) => note.midi)).toEqual([51.4, 75.1])
    expect(down.low).toBe(49.5)
  })

  test("changes the pitch of a note and nothing else about it", () => {
    const up = transposeSemitones(chart, 2)
    expect(up.notes[1]).toEqual({ startSeconds: 2, endSeconds: 3.5, midi: 83.1 })
    expect(up.lines).toBe(chart.lines)
  })

  test("leaves the chart it was given as it was", () => {
    const before = JSON.stringify(chart)
    transposeSemitones(chart, 5)
    expect(JSON.stringify(chart)).toBe(before)
    expect(transposeSemitones(chart, 0)).toEqual(chart)
  })

  test("undoes itself", () => {
    const roundTrip = transposeSemitones(transposeSemitones(chart, 7), -7)
    expect(roundTrip.tuning).toBe(chart.tuning)
    expect(roundTrip.low).toBeCloseTo(chart.low, 10)
    expect(roundTrip.high).toBeCloseTo(chart.high, 10)
    expect(roundTrip.lines).toBe(chart.lines)
    expect(roundTrip.notes).toHaveLength(chart.notes.length)
    for (let i = 0; i < chart.notes.length; i++) {
      expect(roundTrip.notes[i]?.startSeconds).toBe(chart.notes[i]?.startSeconds)
      expect(roundTrip.notes[i]?.endSeconds).toBe(chart.notes[i]?.endSeconds)
      expect(roundTrip.notes[i]?.midi).toBeCloseTo(chart.notes[i]?.midi ?? 0, 10)
    }
  })

  test("identifies golden notes and joins line words", () => {
    expect(isGolden({ startSeconds: 0, endSeconds: 1.19, midi: 60 })).toBe(false)
    expect(isGolden({ startSeconds: 0, endSeconds: 1.2, midi: 60 })).toBe(true)
    expect(
      textOf({
        startSeconds: 0,
        endSeconds: 2,
        words: [
          { startSeconds: 0, endSeconds: 1, text: "hello" },
          { startSeconds: 1, endSeconds: 2, text: "world" }
        ]
      })
    ).toBe("hello world")
  })
})
