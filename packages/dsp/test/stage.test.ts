// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)
//
// Ported from the Rust stage's tests.

import { describe, expect, test } from "vitest"
import { type Chart, isGolden, textOf, transposeSemitones } from "../src/chart.ts"
import { Lanes, linesAt, notesInView } from "../src/stage.ts"

const note = (start: number, end: number, midi: number) => ({ startSeconds: start, endSeconds: end, midi })
const line = (words: ReadonlyArray<readonly [number, number, string]>) => ({
  startSeconds: words[0]?.[0] ?? 0,
  endSeconds: words[words.length - 1]?.[1] ?? 0,
  words: words.map(([start, end, text]) => ({ startSeconds: start, endSeconds: end, text }))
})

const chart = (): Chart => ({
  tuning: 0,
  low: 55,
  high: 67,
  notes: [note(10.0, 10.5, 60), note(10.5, 12.0, 64), note(20.0, 20.4, 79)],
  lines: [
    line([
      [10.0, 10.5, "Never"],
      [10.5, 12.0, "gonna"]
    ]),
    line([
      [13.0, 13.5, "give"],
      [13.5, 14.0, "you"],
      [14.0, 15.0, "up"]
    ]),
    line([[20.0, 21.0, "Never"]])
  ]
})

describe("the stage", () => {
  test("lanes cover the range and fold octaves in", () => {
    const lanes = Lanes.of(chart())
    expect(lanes.count()).toBe(19)
    expect(lanes.place(70)).toBe(0)
    expect(lanes.place(52)).toBe(1)
    // 79 is above the top: it shows an octave down, at 67.
    expect(lanes.place(79)).toBe(lanes.place(67))
    // A singer an octave below the note shows on the note's lane.
    expect(Math.abs(lanes.placeSung(48, 60) - lanes.place(60))).toBeLessThan(1e-6)
    expect(lanes.placeSung(60.5, 60)).toBeGreaterThan(lanes.place(61))
    // Exact negative half-integer tie breaks away from zero like Rust f64::round:
    // (60 - 66) / 12 = -0.5 -> rounds to -1 -> shifted = 54.
    expect(lanes.placeSung(66, 60)).toBeCloseTo(lanes.place(54), 10)
    expect(Number.isNaN(lanes.place(Number.POSITIVE_INFINITY))).toBe(true)
  })

  test("lanes sit a little above and below the song, and no narrower than an octave and a half", () => {
    const wide = Lanes.of({ ...chart(), low: 45, high: 80 })
    expect(wide.bottom).toBe(43)
    expect(wide.top).toBe(82)
    const narrow = Lanes.of({ ...chart(), low: 60, high: 62 })
    expect(narrow.count()).toBe(19)
  })

  test("lanes leave the tuning out of it", () => {
    // A recording a quarter tone sharp of concert pitch sits between the lanes; the chart's
    // tuning moves its notes onto them.
    const flat = Lanes.of(chart())
    const sharp = Lanes.of({ ...chart(), tuning: 0.25, notes: [note(0, 1, 60.25)] })
    expect(sharp.place(60.25)).toBe(flat.place(60))
  })

  test("lanes follow a key change", () => {
    const up = Lanes.of(transposeSemitones(chart(), 3))
    const down = Lanes.of(transposeSemitones(chart(), -5))
    expect(up.top - 3).toBe(Lanes.of(chart()).top)
    expect(down.bottom + 5).toBe(Lanes.of(chart()).bottom)
    // The shifted chart's own notes land where the original's did.
    const shifted = transposeSemitones(chart(), 3)
    for (const [i, original] of chart().notes.entries()) {
      expect(up.place(shifted.notes[i]?.midi ?? Number.NaN)).toBe(Lanes.of(chart()).place(original.midi))
    }
  })

  test("shows the notes around now", () => {
    const lanes = Lanes.of(chart())
    const notes = notesInView(chart(), lanes, 11.0)
    expect(notes.map((shown) => shown.index)).toEqual([0, 1])
    expect(notes.map((shown) => shown.golden)).toEqual([false, true])
    expect(notes[1]).toEqual({ index: 1, start: 10.5, end: 12.0, lane: lanes.place(64), golden: true })
    expect(notesInView(chart(), lanes, 16.0)).toHaveLength(1)
    expect(notesInView(chart(), lanes, 30.0)).toEqual([])
  })

  test("lines follow the song with a count in after a gap", () => {
    const first = linesAt(chart(), 5.0)
    expect(first.current).toBe(0)
    expect(first.nextText).toBe("give you up")
    expect(first.countInTo).toBe(10)
    expect(linesAt(chart(), 12.2).current).toBe(0)
    const second = linesAt(chart(), 12.5)
    expect(second.current).toBe(1)
    expect(second.countInTo).toBeUndefined()
    expect(linesAt(chart(), 16.0).countInTo).toBe(20)
    expect(linesAt(chart(), 16.0).nextText).toBe("")
    expect(linesAt(chart(), 30.0)).toEqual({ current: undefined, nextText: "", countInTo: undefined, scale: 1 })
  })

  test("long lines shrink, counting Unicode code points", () => {
    const stretched = {
      ...chart(),
      lines: [line([[1.0, 2.0, "a-very-long-line-that-goes-on-and-on-and-on"]])]
    }
    expect(linesAt(stretched, 0.0).scale).toBeLessThan(1)
    expect(linesAt(stretched, 0.0).scale).toBeGreaterThanOrEqual(0.55)
    expect(linesAt(chart(), 0.0).scale).toBe(1)
    // 26 surrogate-pair characters is 26 code points (full size), not 52 UTF-16 code units.
    const unicode = {
      ...chart(),
      lines: [line([[1.0, 2.0, "🎵".repeat(26)]])]
    }
    expect(linesAt(unicode, 0.0).scale).toBe(1)
  })

  test("reads a line as its words, and knows a golden note", () => {
    expect(textOf(chart().lines[1] ?? { startSeconds: 0, endSeconds: 0, words: [] })).toBe("give you up")
    const [short, long] = chart().notes
    expect(short !== undefined && isGolden(short)).toBe(false)
    expect(long !== undefined && isGolden(long)).toBe(true)
  })
})
