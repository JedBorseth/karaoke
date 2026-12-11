import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import type { ChartNote, LyricLine } from "@karaoke/api"
import { Effect, FileSystem, Option, Path } from "effect"
import { alignLyrics, alignWords, MIN_LINE_CONFIDENCE, numberWords, spokenOf, tokensOf } from "../src/karaoke/align.ts"
import { makeKaraokeCache } from "../src/karaoke/cache.ts"
import { chartOf, linesOf } from "../src/karaoke/chart.ts"
import { makeChartStore, PITCH_FILE } from "../src/karaoke/charts.ts"
import {
  BLANK,
  LABELS,
  LETTERS_FILE,
  type Letters,
  lettersFrom,
  lettersModelOf,
  lettersOf,
  lettersText,
  UNNAMED_ALIGN_MODEL,
  WORD_GAP
} from "../src/karaoke/letters.ts"
import { pitchTrackText } from "../src/karaoke/track.ts"

const FRAME_RATE = 50
const width = LABELS.length
const labelOf = new Map<string, number>(LABELS.map((label, i) => [label, i]))

/**
 * Letters as the model would hear `heard`: each `[seconds, text]` sung from
 * that time, a letter every three frames with blanks between, `|` between
 * words; blank everywhere else.
 */
const hear = (seconds: number, heard: ReadonlyArray<readonly [number, string]>): Letters => {
  const frames = Math.round(seconds * FRAME_RATE)
  const logProbs = new Float32Array(frames * width).fill(Math.log(0.01 / (width - 1)))
  const spike = new Int32Array(frames).fill(BLANK)
  for (const [start, text] of heard) {
    let frame = Math.round(start * FRAME_RATE)
    text
      .toUpperCase()
      .split(/\s+/u)
      .forEach((word, w) => {
        if (w > 0) {
          spike[frame] = WORD_GAP
          frame += 2
        }
        for (const char of word) {
          const label = labelOf.get(char)
          if (label === undefined) continue
          spike[frame] = label
          frame += 3
        }
      })
  }
  for (let t = 0; t < frames; t++) logProbs[t * width + (spike[t] ?? BLANK)] = Math.log(0.99)
  return { frameRate: FRAME_RATE, frames, logProbs }
}

const lyric = (startSeconds: number, text: string, words: LyricLine["words"] = []): LyricLine => ({
  startSeconds,
  text,
  words
})

const note = (startSeconds: number, endSeconds: number, midi: number): ChartNote => ({ startSeconds, endSeconds, midi })

describe("the letters", () => {
  it("hears a song chunk by chunk, keeping only each chunk's own frames", async () => {
    // 45 s at 16 kHz: chunks of 20 s, each run with a second either side.
    const audio = new Float32Array(45 * 16_000)
    const runs: Array<number> = []
    const letters = await lettersOf(audio, async (chunk) => {
      runs.push(chunk.length)
      const frames = Math.floor((chunk.length - 400) / 320) + 1
      return { logProbs: new Float32Array(frames * width).fill(Math.log(1 / width)), frames }
    })
    assert.deepStrictEqual(runs, [21 * 16_000, 22 * 16_000, 6 * 16_000])
    // The model's last frame needs audio after it: the song's final 20 ms go unheard.
    assert.strictEqual(letters.frames, 45 * 50 - 1)
    assert.strictEqual(letters.logProbs.length, (45 * 50 - 1) * width)
  })

  it("keeps to a byte a letter on disk, and comes back from it", () => {
    const letters = hear(2, [[0.5, "la"]])
    const back = Option.getOrThrow(lettersFrom(lettersText(letters, "wav2vec2-large-960h")))
    assert.strictEqual(back.frames, letters.frames)
    back.logProbs.forEach((value, i) => {
      assert.closeTo(value, Math.max(-255 / 8, letters.logProbs[i] ?? 0), 1 / 16)
    })
  })

  it("won't read another model's letters, or a cut-off file", () => {
    const text = lettersText(hear(1, []), "wav2vec2-large-960h")
    assert.isTrue(Option.isNone(lettersFrom(text.replace('"labels":"-|', '"labels":"_|'))))
    const stored = JSON.parse(text)
    assert.isTrue(Option.isNone(lettersFrom(JSON.stringify({ ...stored, frames: stored.frames + 1 }))))
    assert.isTrue(Option.isNone(lettersFrom("{")))
  })

  it("records the model that heard them; letters kept before that were base's", () => {
    const text = lettersText(hear(1, []), "wav2vec2-large-960h")
    assert.deepStrictEqual(lettersModelOf(text), Option.some("wav2vec2-large-960h"))
    const { model: _, ...unnamed } = JSON.parse(text)
    assert.deepStrictEqual(lettersModelOf(JSON.stringify(unnamed)), Option.some(UNNAMED_ALIGN_MODEL))
    assert.isTrue(Option.isSome(lettersFrom(JSON.stringify(unnamed))))
    assert.isTrue(Option.isNone(lettersModelOf("{")))
  })
})

describe("lining up the lyrics", () => {
  it("spells words in the model's letters, accents and curly apostrophes too", () => {
    assert.deepStrictEqual(tokensOf("Don’t"), [...tokensOf("DON'T")])
    assert.deepStrictEqual(tokensOf("café"), tokensOf("cafe"))
    assert.deepStrictEqual(tokensOf("♪"), [])
    assert.deepStrictEqual(tokensOf("(oh)"), tokensOf("oh"))
  })

  it("spells words as they're sung: abbreviations and numbers said out, edge apostrophes dropped", () => {
    assert.strictEqual(spokenOf("Mr."), "mister")
    assert.strictEqual(spokenOf("&"), "and")
    assert.strictEqual(spokenOf("12:30"), "twelve thirty")
    assert.strictEqual(spokenOf("1999"), "nineteen ninety nine")
    assert.strictEqual(spokenOf("2005"), "two thousand five")
    assert.strictEqual(spokenOf("'Cause"), "Cause")
    assert.strictEqual(spokenOf("comin',"), "comin,")
    assert.strictEqual(spokenOf("don't"), "don't")
    assert.strictEqual(numberWords(45), "forty five")
    assert.strictEqual(numberWords(1905), "nineteen oh five")
    // The words of a number are one word, a gap between them.
    assert.deepStrictEqual(tokensOf("12"), [...tokensOf("twelve")])
    assert.deepStrictEqual(tokensOf("21"), [...tokensOf("twenty"), WORD_GAP, ...tokensOf("one")])
  })

  it("finds each word where it's sung, whatever is heard around it", () => {
    const letters = hear(8, [
      [0.5, "something else"],
      [3, "hold on"],
      [6, "more noise"]
    ])
    const line = alignWords(letters, ["Hold", "on"], 1.5, 5.5)
    assert.isDefined(line)
    assert.closeTo(line?.words[0]?.startSeconds ?? 0, 3, 0.021)
    // "hold" is four letters three frames apart, then a gap.
    assert.closeTo(line?.words[1]?.startSeconds ?? 0, 3 + (4 * 3 + 2) / FRAME_RATE, 0.021)
    assert.isAbove(line?.confidence ?? 0, 0.9)
  })

  it("gives a word with no letters no time, and a window too short none at all", () => {
    const letters = hear(4, [[1, "at"]])
    const line = alignWords(letters, ["at", "♪"], 0.5, 3)
    assert.isDefined(line?.words[0])
    assert.isUndefined(line?.words[1])
    assert.isUndefined(alignWords(letters, ["♪"], 0, 3))
    assert.isUndefined(alignWords(letters, ["supercalifragilistic"], 1, 1.1))
  })

  it("is unsure of words it doesn't hear", () => {
    const letters = hear(4, [])
    const line = alignWords(letters, ["never", "heard"], 0, 4)
    assert.isBelow(line?.confidence ?? 0, MIN_LINE_CONFIDENCE)
  })

  it("finds how late the song runs against LRCLIB, and each line past it", () => {
    // Sung 0.8 s after LRCLIB's times, a little further than a first look reaches for the last line.
    const lines = [lyric(2, "first line"), lyric(5, "second line"), lyric(8, ""), lyric(10, "third line")]
    const letters = hear(16, [
      [2.8, "first line"],
      [5.8, "second line"],
      [10.8, "third line"]
    ])
    const aligned = alignLyrics(letters, lines, 16)
    assert.closeTo(aligned.offsetSeconds, 0.8, 0.021)
    assert.isUndefined(aligned.lines[2])
    assert.closeTo(aligned.lines[3]?.words[0]?.startSeconds ?? 0, 10.8, 0.021)
  })

  it("keeps repeated lines to their own singing, in order", () => {
    // The second line sings what the first does: looked for alone, it could take the first's.
    const lines = [lyric(1, "how can I get through"), lyric(3, "how can I get through"), lyric(5.5, "to the moon")]
    const letters = hear(9, [
      [1.3, "how can I get through"],
      [3.6, "how can I get through"],
      [5.8, "to the moon"]
    ])
    const aligned = alignLyrics(letters, lines, 9)
    assert.closeTo(aligned.lines[0]?.words[0]?.startSeconds ?? 0, 1.3, 0.021)
    assert.closeTo(aligned.lines[1]?.words[0]?.startSeconds ?? 0, 3.6, 0.021)
    assert.closeTo(aligned.lines[2]?.words[0]?.startSeconds ?? 0, 5.8, 0.021)
  })

  it("passes over words in parentheses that aren't sung, and finds the rest", () => {
    const lines = [lyric(1, "early afternoon (I wanna go to the moon)"), lyric(4, "take you to the moon")]
    const letters = hear(8, [
      [1.2, "early afternoon"],
      [4.2, "take you to the moon"]
    ])
    const aligned = alignLyrics(letters, lines, 8)
    const first = aligned.lines[0]
    assert.closeTo(first?.words[0]?.startSeconds ?? 0, 1.2, 0.021)
    assert.isDefined(first?.words[1])
    // "(I wanna go to the moon)" isn't heard: passed over, not crushed in somewhere.
    assert.isTrue(first?.words.slice(2).every((word) => word === undefined))
    assert.closeTo(aligned.lines[1]?.words[0]?.startSeconds ?? 0, 4.2, 0.021)
  })

  it("leaves out a line it isn't sure of, or one found out of order", () => {
    const lines = [lyric(1, "one two"), lyric(2, "one two"), lyric(6, "nowhere")]
    const letters = hear(9, [[1, "one two"]])
    const aligned = alignLyrics(letters, lines, 9)
    assert.isDefined(aligned.lines[0])
    // Its only singing is the line before's.
    assert.isUndefined(aligned.lines[1])
    assert.isUndefined(aligned.lines[2])
  })
})

describe("the chart's words, lined up", () => {
  it("times a found line's words from the singing, held while it goes on", () => {
    const lines = [lyric(1, "hold on"), lyric(5, "to me")]
    const letters = hear(9, [
      [1.6, "hold on"],
      [5.6, "to me"]
    ])
    const notes = [note(1.6, 2.5, 60), note(2.5, 3.4, 62), note(5.6, 6.2, 64), note(6.3, 7.5, 65)]
    const charted = linesOf(lines, notes, 9, alignLyrics(letters, lines, 9))
    const words = charted.flatMap((line) => line.words)
    assert.deepStrictEqual(
      words.map((word) => word.text),
      ["hold", "on", "to", "me"]
    )
    assert.closeTo(words[0]?.startSeconds ?? 0, 1.6, 0.021)
    assert.closeTo(words[2]?.startSeconds ?? 0, 5.6, 0.021)
    // "on" holds to the end of its note, not just its letters.
    assert.closeTo(words[1]?.endSeconds ?? 0, 3.4, 1e-9)
    assert.closeTo(words[3]?.endSeconds ?? 0, 7.5, 1e-9)
  })

  it("moves a line it couldn't find by the song's offset", () => {
    const lines = [lyric(1, "aa bb"), lyric(4, "cc dd"), lyric(7, "ee ff"), lyric(10, "mumbled")]
    const letters = hear(14, [
      [1.5, "aa bb"],
      [4.5, "cc dd"],
      [7.5, "ee ff"]
    ])
    const aligned = alignLyrics(letters, lines, 14)
    assert.isUndefined(aligned.lines[3])
    const charted = linesOf(lines, [], 14, aligned)
    assert.closeTo(charted[3]?.startSeconds ?? 0, 10.5, 0.021)
    // Without the letters it's where LRCLIB says.
    assert.strictEqual(linesOf(lines, [], 14)[3]?.startSeconds, 10)
  })

  it("moves word times LRCLIB gives by the offset too", () => {
    const lines = [
      lyric(1, "aa bb"),
      lyric(4, "cc dd"),
      lyric(7, "ee ff"),
      lyric(10, "mumbled words", [
        { startSeconds: 10, text: "mumbled " },
        { startSeconds: 10.6, text: "words" }
      ])
    ]
    const letters = hear(14, [
      [1.5, "aa bb"],
      [4.5, "cc dd"],
      [7.5, "ee ff"]
    ])
    const words = linesOf(lines, [], 14, alignLyrics(letters, lines, 14))[3]?.words
    assert.closeTo(words?.[0]?.startSeconds ?? 0, 10.5, 0.021)
    assert.closeTo(words?.[1]?.startSeconds ?? 0, 11.1, 0.021)
  })

  it("spreads words passed over after the words heard, not crushed together", () => {
    const lines = [lyric(1, "early afternoon (I wanna go)"), lyric(6, "take you")]
    const letters = hear(9, [
      [1.2, "early afternoon"],
      [6.2, "take you"]
    ])
    const words = linesOf(lines, [], 9, alignLyrics(letters, lines, 9))[0]?.words ?? []
    assert.deepStrictEqual(
      words.map((word) => word.text),
      ["early", "afternoon", "(I", "wanna", "go)"]
    )
    const unheard = words.slice(2)
    for (const word of unheard) assert.isAtLeast(word.endSeconds - word.startSeconds, 0.2)
    assert.isBelow(unheard.at(-1)?.endSeconds ?? 0, 6.2)
  })

  it("charts without letters as before", () => {
    const track = { frameRate: 100, midi: new Float32Array(300).fill(Number.NaN), rms: new Float32Array(300) }
    const lines = [lyric(0.5, "one more time")]
    assert.deepStrictEqual(chartOf(track, lines), chartOf(track, lines, null))
  })
})

describe("the chart store", () => {
  it.effect("lines the lyrics up with the track's letters", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-align-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cache = makeKaraokeCache(fs, path, directory, 1e9)
      const videoId = "fJ9rUzIMcZQ"
      const silence = { frameRate: 100, midi: new Float32Array(1200).fill(Number.NaN), rms: new Float32Array(1200) }
      mkdirSync(cache.partFolder(videoId))
      writeFileSync(join(cache.partFolder(videoId), PITCH_FILE), pitchTrackText(silence))
      writeFileSync(
        join(cache.partFolder(videoId), LETTERS_FILE),
        lettersText(
          hear(12, [
            [1.4, "one more"],
            [4.4, "time again"],
            [7.4, "and again"]
          ]),
          "wav2vec2-large-960h"
        )
      )
      yield* cache.keep(videoId, 1, "cpu")
      const store = makeChartStore(
        cache,
        () => Effect.succeed(Option.some([lyric(1, "One more"), lyric(4, "time again"), lyric(7, "and again")])),
        () => 5_000
      )
      const chart = yield* store.chart(videoId)
      assert.deepStrictEqual(
        Option.map(chart, (chart) => chart.lines.map((line) => Math.round(line.startSeconds * 10) / 10)),
        Option.some([1.4, 4.4, 7.4])
      )
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("the letters' times", () => {
  it("says when each of a word's letters is first heard, one for each of its tokens", () => {
    // `hear` sings a letter every three frames, with a two-frame gap between words.
    const letters = hear(4, [[1, "hello you"]])
    const aligned = alignWords(letters, ["hello", "you"], 0, 4)
    const [hello, you] = aligned?.words ?? []
    assert.deepStrictEqual(
      hello?.letterSeconds.map((seconds) => Number(seconds.toFixed(2))),
      [1, 1.06, 1.12, 1.18, 1.24]
    )
    assert.strictEqual(hello?.letterSeconds[0], hello?.startSeconds)
    assert.strictEqual(you?.letterSeconds.length, tokensOf("you").length)
    // The whole-song path gives them too.
    const song = alignLyrics(letters, [{ startSeconds: 1, text: "hello you", words: [] }], 4)
    assert.deepStrictEqual(
      song.lines[0]?.words[0]?.letterSeconds.map((seconds) => Number(seconds.toFixed(2))),
      [1, 1.06, 1.12, 1.18, 1.24]
    )
  })
})
