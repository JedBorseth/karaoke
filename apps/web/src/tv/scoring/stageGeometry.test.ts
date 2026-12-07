import { assert, describe, it } from "@effect/vitest"
import type { Chart } from "@karaoke/dsp"
import {
  across,
  beadsInWindow,
  easeTowards,
  hueOfPlace,
  layoutWords,
  lineStartsInWindow,
  MAX_SPARKS,
  notesInWindow,
  SING_LINE,
  Sparks,
  STAGE_AHEAD_SECONDS,
  STAGE_PAST_SECONDS,
  windowAt,
  wordsInWindow
} from "./stageGeometry.ts"

/** Two lines: the first after a long rest from the song's start, the second straight after it. */
const chart: Chart = {
  tuning: 0,
  low: 60,
  high: 65,
  notes: [
    { startSeconds: 5, endSeconds: 6, midi: 60 },
    { startSeconds: 6, endSeconds: 7, midi: 62 },
    { startSeconds: 8, endSeconds: 9, midi: 64 },
    { startSeconds: 20, endSeconds: 21, midi: 65 }
  ],
  lines: [
    {
      startSeconds: 5,
      endSeconds: 7,
      words: [
        { startSeconds: 5, endSeconds: 6, text: "Hold" },
        { startSeconds: 6, endSeconds: 7, text: "on" }
      ]
    },
    {
      startSeconds: 8,
      endSeconds: 9,
      words: [{ startSeconds: 8, endSeconds: 9, text: "tight" }]
    },
    {
      startSeconds: 20,
      endSeconds: 21,
      words: [{ startSeconds: 20, endSeconds: 21, text: "again" }]
    }
  ]
}

describe("the stage's window", () => {
  it("puts the moment being sung on the sing line, with more coming up than gone by", () => {
    const window = windowAt(10)
    assert.deepStrictEqual(window, { from: 10 - STAGE_PAST_SECONDS, to: 10 + STAGE_AHEAD_SECONDS })
    assert.closeTo(across(window, 10), SING_LINE, 1e-9)
    assert.strictEqual(across(window, window.from), 0)
    assert.strictEqual(across(window, window.to), 1)
    assert.isBelow(SING_LINE, 0.5)
  })

  it("shows the notes at least partly in view", () => {
    // At 6.5: notes from 4.9 to 11.9.
    assert.deepStrictEqual(notesInWindow(chart, windowAt(6.5)), [0, 1, 2])
    // At 9.5: 7.9 to 14.9; the note that ended at 7 is gone.
    assert.deepStrictEqual(notesInWindow(chart, windowAt(9.5)), [2])
    assert.deepStrictEqual(notesInWindow(chart, windowAt(30)), [])
  })

  it("shows the words in view, with their lines", () => {
    assert.deepStrictEqual(
      wordsInWindow(chart, windowAt(6.5)).map((word) => [word.text, word.line]),
      [
        ["Hold", 0],
        ["on", 0],
        ["tight", 1]
      ]
    )
    assert.deepStrictEqual(
      wordsInWindow(chart, windowAt(16)).map((word) => word.text),
      ["again"]
    )
  })

  it("marks where each line in view starts", () => {
    assert.deepStrictEqual(lineStartsInWindow(chart, windowAt(6.5)), [5, 8])
  })
})

describe("the words along the stage", () => {
  it("sit under the moment they start when there's room", () => {
    assert.deepStrictEqual(layoutWords([0, 100, 200], [50, 50, 50], 10), [0, 100, 200])
  })

  it("move right just enough to clear the word before", () => {
    assert.deepStrictEqual(layoutWords([0, 30, 200], [50, 50, 50], 10), [0, 60, 200])
    // A pushed word pushes the next one in turn.
    assert.deepStrictEqual(layoutWords([0, 30, 80], [50, 50, 50], 10), [0, 60, 120])
  })
})

describe("the count-in", () => {
  it("rolls three beads up to a line after a rest, one a second", () => {
    assert.deepStrictEqual(beadsInWindow(chart, windowAt(0)), [
      { atSeconds: 2, count: 3 },
      { atSeconds: 3, count: 2 },
      { atSeconds: 4, count: 1 }
    ])
    // A line straight after another isn't counted in; the one after a long rest is.
    assert.deepStrictEqual(beadsInWindow(chart, windowAt(15)), [
      { atSeconds: 17, count: 3 },
      { atSeconds: 18, count: 2 },
      { atSeconds: 19, count: 1 }
    ])
    assert.deepStrictEqual(beadsInWindow(chart, windowAt(7)), [])
  })
})

describe("the sparks", () => {
  it("fly back and up from where they're thrown, fall, and burn out", () => {
    const sparks = new Sparks(() => 0.3)
    sparks.burst(100, 100, 3, 10, 200)
    assert.strictEqual(sparks.all.length, 3)
    const spark = sparks.all[0]
    assert.isDefined(spark)
    if (spark === undefined) return
    assert.isBelow(spark.vx, 0)
    assert.isBelow(spark.vy, 0)
    const fallingFrom = spark.vy
    sparks.step(0.1, 10)
    assert.isBelow(spark.x, 100)
    assert.isAbove(spark.vy, fallingFrom)
    sparks.step(5, 10)
    assert.strictEqual(sparks.all.length, 0)
  })

  it("keep only the newest when there are too many", () => {
    const sparks = new Sparks(() => 0.5)
    sparks.burst(0, 0, MAX_SPARKS + 50, 10, 200)
    assert.strictEqual(sparks.all.length, MAX_SPARKS)
  })
})

describe("the stage's colors and counters", () => {
  it("tints high notes cool and low ones warm", () => {
    assert.strictEqual(hueOfPlace(0), 190)
    assert.strictEqual(hueOfPlace(1), 320)
    assert.strictEqual(hueOfPlace(Number.NaN), 255)
  })

  it("counts a score up towards its target, landing on it", () => {
    const step = easeTowards(0, 1000, 1 / 60)
    assert.isAbove(step, 0)
    assert.isBelow(step, 1000)
    assert.strictEqual(easeTowards(999.8, 1000, 1 / 60), 1000)
    assert.strictEqual(easeTowards(0, 1000, 1), 1000)
  })
})
