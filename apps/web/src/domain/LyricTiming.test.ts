import { assert, describe, it } from "@effect/vitest"
import type { LyricLine } from "@karaoke/api"
import {
  guessedLineShare,
  lineState,
  lyricCursor,
  maxGuessedWordSeconds,
  type TimedLine,
  timedLines,
  wordProgress
} from "./LyricTiming.ts"

const line = (startSeconds: number, text: string, words: LyricLine["words"] = []): LyricLine => ({
  startSeconds,
  text,
  words
})

describe("timedLines", () => {
  it("keeps sung lines and ends each where the next line or break starts", () => {
    const lines = timedLines([line(10, "One two"), line(14, ""), line(30, "Three")], 200)
    assert.deepStrictEqual(
      lines.map(({ startSeconds, endSeconds }) => [startSeconds, endSeconds]),
      [
        [10, 14],
        [30, 200]
      ]
    )
  })

  it("spreads a line's words over the time it's sung, longer words taking longer", () => {
    const [timed] = timedLines([line(10, "I  bless the rains"), line(20, "Next")])
    assert.isDefined(timed)
    if (timed === undefined) return
    assert.deepStrictEqual(
      timed.words.map((word) => word.text),
      ["I", "bless", "the", "rains"]
    )
    const first = timed.words[0]
    const last = timed.words[3]
    assert.strictEqual(first?.startSeconds, 10)
    // Four words cap the line at 4 × 0.8 s, well before the next line.
    assert.closeTo(last?.endSeconds ?? Number.NaN, 10 + 4 * maxGuessedWordSeconds, 1e-9)
    // Contiguous, and "bless" outlasts "I".
    timed.words.slice(1).forEach((word, i) => {
      assert.closeTo(word.startSeconds, timed.words[i]?.endSeconds ?? Number.NaN, 1e-9)
    })
    const duration = (i: number) => (timed.words[i]?.endSeconds ?? 0) - (timed.words[i]?.startSeconds ?? 0)
    assert.isAbove(duration(1), duration(0))
  })

  it("finishes a fast line before the next one starts", () => {
    const [timed] = timedLines([line(0, "so many words in a very quick line"), line(2, "Next")])
    const last = timed?.words[timed.words.length - 1]
    assert.closeTo(last?.endSeconds ?? Number.NaN, 2 * guessedLineShare, 1e-9)
  })

  it("uses word times when the lyrics have them", () => {
    const [timed] = timedLines([
      line(5, "Hello world", [
        { startSeconds: 5, text: "Hello " },
        { startSeconds: 5.6, text: "world" }
      ]),
      line(9, "Next")
    ])
    assert.deepStrictEqual(timed?.words, [
      { text: "Hello", startSeconds: 5, endSeconds: 5.6 },
      { text: "world", startSeconds: 5.6, endSeconds: 5.6 + 2 * maxGuessedWordSeconds }
    ])
  })

  it("gives the last line a few seconds when the song's length is unknown", () => {
    const [timed] = timedLines([line(100, "Bye")])
    assert.strictEqual(timed?.endSeconds, 106)
  })
})

describe("lyricCursor", () => {
  const lines: ReadonlyArray<TimedLine> = timedLines([
    line(10, "One"),
    line(14, "Two"),
    line(18, ""),
    line(30, "Three")
  ])

  it("waits on the first line during the intro", () => {
    assert.deepStrictEqual(lyricCursor(lines, 0), { index: 0, singing: false })
    assert.deepStrictEqual(lyricCursor([], 5), { index: 0, singing: false })
  })

  it("follows the line being sung, a little early", () => {
    assert.deepStrictEqual(lyricCursor(lines, 9.9), { index: 0, singing: true })
    assert.deepStrictEqual(lyricCursor(lines, 15), { index: 1, singing: true })
  })

  it("waits on the next line during a break, and stays on the last at the end", () => {
    assert.deepStrictEqual(lyricCursor(lines, 20), { index: 2, singing: false })
    assert.deepStrictEqual(lyricCursor(lines, 1000), { index: 2, singing: false })
  })

  it("tells each line's state", () => {
    const [one, two] = lines
    assert.isDefined(one)
    assert.isDefined(two)
    if (one === undefined || two === undefined) return
    assert.strictEqual(lineState(one, 15), "past")
    assert.strictEqual(lineState(two, 15), "active")
    assert.strictEqual(lineState(two, 5), "next")
  })
})

describe("wordProgress", () => {
  const word = { text: "rains", startSeconds: 10, endSeconds: 11 }
  it("wipes from 0 to 1 across the word", () => {
    assert.strictEqual(wordProgress(word, 9), 0)
    assert.closeTo(wordProgress(word, 10.25), 0.25, 1e-9)
    assert.strictEqual(wordProgress(word, 12), 1)
    assert.strictEqual(wordProgress({ ...word, endSeconds: 10 }, 10), 0)
    assert.strictEqual(wordProgress({ ...word, endSeconds: 10 }, 10.01), 1)
  })
})
