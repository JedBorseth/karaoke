// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { type ChartNote, type LyricLine, SongId } from "@karaoke/api"
import { linesAt, Scorer } from "@karaoke/dsp"
import { Effect, FileSystem, Option, Path } from "effect"
import { makeKaraokeCache } from "../src/karaoke/cache.ts"
import {
  chartFor,
  chartOf,
  fitNotesToWords,
  fixOctaveSlips,
  fixStrays,
  lineNotes,
  linesOf,
  mergeNotes,
  notesOf,
  syllablesOf,
  timeWords,
  tuningOf
} from "../src/karaoke/chart.ts"
import {
  CHART_FILE,
  CHART_VERSION,
  chartText,
  keptChart,
  LYRICS_RETRY_MS,
  makeChartStore,
  PITCH_FILE
} from "../src/karaoke/charts.ts"
import { PITCH_TRACKER, type PitchTrack, pitchTrack, pitchTrackOf, pitchTrackText } from "../src/karaoke/track.ts"
import { MATCHER_VERSION } from "../src/lyrics/lrclib.ts"

const RATE = 44_100
const midiHz = (midi: number) => 440 * 2 ** ((midi - 69) / 12)

/** A sung line as stereo samples: each `[midi, seconds]` a tone with harmonics, NaN a rest. */
const sing = (parts: ReadonlyArray<readonly [number, number]>): { left: Float32Array; right: Float32Array } => {
  const total = Math.round(parts.reduce((sum, [, seconds]) => sum + seconds, 0) * RATE)
  const left = new Float32Array(total)
  let at = 0
  let phase = 0
  for (const [midi, seconds] of parts) {
    const count = Math.round(seconds * RATE)
    for (let i = 0; i < count; i++) {
      if (!Number.isNaN(midi)) {
        phase += (2 * Math.PI * midiHz(midi)) / RATE
        left[at + i] = 0.3 * Math.sin(phase) + 0.15 * Math.sin(2 * phase) + 0.07 * Math.sin(3 * phase)
      }
    }
    at += count
  }
  return { left, right: left.slice() }
}

const note = (startSeconds: number, endSeconds: number, midi: number): ChartNote => ({
  startSeconds,
  endSeconds,
  midi
})

const lyric = (startSeconds: number, text: string, words: LyricLine["words"] = []): LyricLine => ({
  startSeconds,
  text,
  words
})

describe("the melody's notes", () => {
  it("finds a sung line's notes, at their times", () => {
    const song = sing([
      [Number.NaN, 0.5],
      [57, 0.6],
      [60, 0.4],
      [Number.NaN, 0.3],
      [64, 0.8],
      [Number.NaN, 0.4]
    ])
    const notes = notesOf(pitchTrack(song.left, song.right, RATE))
    assert.deepStrictEqual(
      notes.map((found) => Math.round(found.midi)),
      [57, 60, 64]
    )
    assert.closeTo(notes[0]?.startSeconds ?? 0, 0.5, 0.05)
    assert.closeTo(notes[1]?.startSeconds ?? 0, 1.1, 0.05)
    assert.closeTo(notes[2]?.startSeconds ?? 0, 1.8, 0.05)
    assert.closeTo(notes[2]?.endSeconds ?? 0, 2.6, 0.05)
  })

  it("keeps vibrato one note, and drops a blip too short to sing", () => {
    // ±0.4 semitones at 5 Hz, then a 30 ms chirp after a rest.
    const frameRate = 100
    const midi: Array<number> = []
    for (let t = 0; t < 150; t++) midi.push(62 + 0.4 * Math.sin((2 * Math.PI * 5 * t) / frameRate))
    for (let t = 0; t < 20; t++) midi.push(Number.NaN)
    for (let t = 0; t < 3; t++) midi.push(70)
    for (let t = 0; t < 20; t++) midi.push(Number.NaN)
    const track: PitchTrack = {
      frameRate,
      midi: Float32Array.from(midi),
      rms: Float32Array.from(midi, (value) => (Number.isNaN(value) ? 0 : 0.2))
    }
    const notes = notesOf(track)
    assert.strictEqual(notes.length, 1)
    assert.closeTo(notes[0]?.midi ?? 0, 62, 0.2)
    assert.closeTo(notes[0]?.endSeconds ?? 0, 1.5, 0.02)
  })

  it("leaves out what the separation left behind: pitched but quiet", () => {
    const frameRate = 100
    const midi = Float32Array.from({ length: 200 }, () => 60)
    const rms = Float32Array.from({ length: 200 }, (_, t) => (t < 100 ? 0.2 : 0.005))
    const notes = notesOf({ frameRate, midi, rms })
    assert.strictEqual(notes.length, 1)
    assert.closeTo(notes[0]?.endSeconds ?? 0, 1, 0.02)
  })

  it("moves a short octave slip back; a held leap stays", () => {
    const slipped = fixOctaveSlips([note(0, 0.5, 60), note(0.5, 0.6, 74), note(0.6, 1, 62)])
    assert.strictEqual(slipped[1]?.midi, 62)
    const held = fixOctaveSlips([note(0, 0.5, 60), note(0.5, 1.5, 74), note(1.5, 2, 62)])
    assert.strictEqual(held[1]?.midi, 74)
  })

  it("moves a held octave error back into the melody, and drops a short stray", () => {
    const melody = [note(0, 0.5, 60), note(0.5, 1, 62), note(1, 1.5, 64), note(1.5, 2, 62)]
    const fixed = fixStrays([
      ...melody,
      // A whole second an octave up: the tracker held half the period.
      note(2, 3, 74.2),
      // A blip a twelfth up: the third harmonic.
      note(3, 3.15, 81),
      note(3.2, 3.7, 60),
      // Too far off to be an octave error, and held: a leap, kept.
      note(3.7, 4.5, 79)
    ])
    assert.deepStrictEqual(
      fixed.map((found) => Math.round(found.midi * 10) / 10),
      [60, 62, 64, 62, 62.2, 60, 79]
    )
    // Too few notes around to judge by: left as they are.
    assert.deepStrictEqual(fixStrays([note(0, 1, 60), note(1, 1.1, 81)]), [note(0, 1, 60), note(1, 1.1, 81)])
  })

  it("joins close notes of one pitch, weighted by length", () => {
    const merged = mergeNotes([note(0, 0.3, 60), note(0.32, 0.42, 60.3), note(0.8, 1, 60)])
    assert.strictEqual(merged.length, 2)
    assert.strictEqual(merged[0]?.endSeconds, 0.42)
    assert.closeTo(merged[0]?.midi ?? 0, 60.075, 1e-3)
  })

  it("finds how far from concert pitch the notes sit", () => {
    assert.closeTo(tuningOf([note(0, 1, 60.2), note(1, 2, 64.2)]), 0.2, 1e-5)
    assert.closeTo(tuningOf([note(0, 1, 59.6), note(1, 2, 61.6)]), -0.4, 1e-5)
    assert.strictEqual(tuningOf([]), 0)
  })
})

describe("fitting the notes to the words", () => {
  /** A track at 100 frames a second: each `[midi, seconds, rms]` a stretch, NaN unvoiced. */
  const trackOf = (parts: ReadonlyArray<readonly [number, number, number]>): PitchTrack => {
    const midi: Array<number> = []
    const rms: Array<number> = []
    for (const [pitch, seconds, level] of parts) {
      for (let t = 0; t < Math.round(seconds * 100); t++) {
        midi.push(pitch)
        rms.push(level)
      }
    }
    return { frameRate: 100, midi: Float32Array.from(midi), rms: Float32Array.from(rms) }
  }
  const word = (startSeconds: number, endSeconds: number) => ({ startSeconds, endSeconds })

  it("cuts a note sung across two words where the second's consonant is quietest", () => {
    // "la la" on one pitch: one note, the voice dipping at 1.02 s.
    const track = trackOf([
      [Number.NaN, 0.5, 0],
      [60, 0.52, 0.2],
      [60, 0.01, 0.05],
      [60, 0.47, 0.2]
    ])
    const fitted = fitNotesToWords([note(0.5, 1.5, 60)], [word(0.5, 1), word(1, 1.5)], track)
    assert.strictEqual(fitted.length, 2)
    assert.closeTo(fitted[0]?.endSeconds ?? 0, 1.02, 1e-9)
    assert.closeTo(fitted[1]?.startSeconds ?? 0, 1.02, 1e-9)
    assert.deepStrictEqual(
      fitted.map((found) => found.midi),
      [60, 60]
    )
  })

  it("leaves a note alone when a word starts near its start, or too near its end to cut", () => {
    const track = trackOf([
      [Number.NaN, 0.5, 0],
      [60, 1, 0.2]
    ])
    const notes = [note(0.5, 1.5, 60)]
    assert.deepStrictEqual(fitNotesToWords(notes, [word(0.55, 1.45)], track), notes)
    assert.deepStrictEqual(fitNotesToWords(notes, [word(0.5, 1.45), word(1.45, 1.6)], track), notes)
  })

  it("gives a sung word without a note one, at the pitch it holds past its scoop", () => {
    // A word the notes missed: a scoop up from 57, then 62 held.
    const track = trackOf([
      [Number.NaN, 1.04, 0],
      [57, 0.04, 0.02],
      [62, 0.3, 0.02],
      [Number.NaN, 0.5, 0]
    ])
    const fitted = fitNotesToWords([note(0, 0.8, 60)], [word(0, 0.8), word(1, 1.6)], track)
    assert.strictEqual(fitted.length, 2)
    const added = fitted[1]
    // It starts with the word: the voice came in a moment after.
    assert.closeTo(added?.startSeconds ?? 0, 1, 1e-9)
    assert.closeTo(added?.endSeconds ?? 0, 1.38, 1e-9)
    assert.closeTo(added?.midi ?? 0, 62, 1e-9)
  })

  it("gives no note to a word with no voice under it", () => {
    const track = trackOf([[Number.NaN, 2, 0]])
    assert.deepStrictEqual(fitNotesToWords([], [word(0.5, 1)], track), [])
  })
})

describe("timing the words", () => {
  it("counts syllables as vowel groups, at least one", () => {
    assert.strictEqual(syllablesOf("everything"), 4)
    assert.strictEqual(syllablesOf("love"), 2)
    assert.strictEqual(syllablesOf("rhythm"), 1)
    assert.strictEqual(syllablesOf("I"), 1)
  })

  it("snaps words onto the notes they fall on, in order", () => {
    // A syllable each, so each word gets a third of the singing.
    const notes = [note(10, 10.5, 60), note(10.55, 11.2, 62), note(11.3, 11.9, 64)]
    const words = timeWords(["I", "sing", "loud"], 10, 13, notes)
    assert.deepStrictEqual(
      words.map((word) => word.startSeconds),
      [10, 10.55, 11.3]
    )
    assert.deepStrictEqual(
      words.map((word) => word.endSeconds),
      [10.5, 11.2, 11.9]
    )
    // Two syllables take twice the singing.
    const longer = timeWords(["I", "never"], 10, 13, [note(10, 11.2, 60)])
    assert.closeTo(longer[1]?.startSeconds ?? 0, 10.4, 1e-9)
  })

  it("ends a word where its singing stops, not across the rest after it", () => {
    // "Where it" sung, a rest of three seconds, then "began".
    const notes = [note(15.6, 16.4, 54), note(18.9, 19.5, 51), note(19.6, 20.2, 52)]
    const words = timeWords(["Where", "it", "began"], 15.6, 21, notes)
    assert.deepStrictEqual(
      words.map((word) => word.text),
      ["Where", "it", "began"]
    )
    assert.isAtMost(words[1]?.endSeconds ?? 99, 16.5)
    assert.isAtLeast(words[2]?.startSeconds ?? 0, 18.9)
  })

  it("spreads a line with no singing found over its time", () => {
    const words = timeWords(["cat", "dog"], 5, 9, [])
    assert.strictEqual(words[0]?.startSeconds, 5)
    assert.closeTo(words[1]?.startSeconds ?? 0, 5.3, 1e-9)
    assert.closeTo(words[1]?.endSeconds ?? 0, 5.6, 1e-9)
  })

  it("spreads a line over its time when the singing found is too little for its syllables", () => {
    // Ten words, and only a tenth of a second of notes: a faint echo, not the line.
    const texts = "how can I get through how can I get through".split(" ")
    const words = timeWords(texts, 10, 13, [note(10.2, 10.3, 60)])
    for (let i = 1; i < words.length; i++) {
      assert.closeTo((words[i]?.startSeconds ?? 0) - (words[i - 1]?.startSeconds ?? 0), 0.3, 1e-9)
    }
  })

  it("keeps word times LRCLIB gives, and skips breaks", () => {
    const lines = linesOf(
      [
        lyric(1, "Never gonna", [
          { startSeconds: 1, text: "Never " },
          { startSeconds: 1.6, text: "gonna" }
        ]),
        lyric(3, ""),
        lyric(4, "give you up")
      ],
      [note(1, 2.2, 60), note(4, 4.4, 62), note(4.5, 5, 64), note(5.1, 6, 65)],
      20
    )
    assert.strictEqual(lines.length, 2)
    assert.deepStrictEqual(lines[0]?.words, [
      { startSeconds: 1, endSeconds: 1.6, text: "Never" },
      { startSeconds: 1.6, endSeconds: 2.2, text: "gonna" }
    ])
    assert.deepStrictEqual(
      lines[1]?.words.map((word) => word.text),
      ["give", "you", "up"]
    )
    assert.strictEqual(lines[1]?.endSeconds, 6)
  })

  it("starts a line's words after the line before ends, not on its notes", () => {
    // The second line's time comes a moment after the first one's last note starts.
    const notes = [note(1, 1.5, 60), note(1.5, 2.3, 62), note(2.4, 3, 64)]
    const lines = linesOf([lyric(1, "la la"), lyric(2.2, "da")], notes, 10)
    const firstEnd = lines[0]?.endSeconds ?? 0
    assert.isAtMost(firstEnd, 2.2)
    assert.isAtLeast(lines[1]?.startSeconds ?? 0, firstEnd)
  })

  it("gives each line its notes, as the scorer counts them", () => {
    const notes = [note(1, 2.2, 60), note(4, 4.4, 62), note(4.5, 5, 64), note(5.1, 6, 65), note(9, 9.5, 60)]
    const lines = linesOf([lyric(1, "Never gonna"), lyric(3.9, "give you up"), lyric(8, "la")], notes, 20)
    assert.deepStrictEqual(
      lines.map((line) => [line.firstNote, line.noteCount]),
      [
        [0, 1],
        [1, 3],
        [4, 1]
      ]
    )
    // A line before any singing, or after it all, has none.
    assert.deepStrictEqual(lineNotes(notes, 0, 0.5), { firstNote: 0, noteCount: 0 })
    assert.deepStrictEqual(lineNotes(notes, 20, 21), { firstNote: 5, noteCount: 0 })
  })
})

describe("the chart", () => {
  const song = sing([
    [Number.NaN, 0.5],
    [57, 0.6],
    [60, 0.4],
    [Number.NaN, 0.3],
    [64, 0.8],
    [Number.NaN, 0.4]
  ])
  const track = pitchTrack(song.left, song.right, RATE)
  const videoId = SongId.make("fJ9rUzIMcZQ")

  it("still has its notes without timed lyrics", () => {
    const quiet = sing([
      [Number.NaN, 0.3],
      [62, 0.5],
      [Number.NaN, 0.3]
    ])
    const chart = chartOf(pitchTrack(quiet.left, quiet.right, RATE), null)
    assert.deepStrictEqual(chart.lines, [])
    assert.strictEqual(chart.notes.length, 1)
    assert.closeTo(chart.low, 62, 0.5)
    assert.closeTo(chart.high, 62, 0.5)
  })

  it("moves to another key without moving its words or tuning", () => {
    const chart = chartOf(track, [lyric(0.5, "One more time")])
    const up = chartFor(videoId, chart, 2)
    assert.strictEqual(up.videoId, videoId)
    assert.strictEqual(up.keyShift, 2)
    assert.deepStrictEqual(
      up.notes.map((found) => Math.round(found.midi - 2)),
      chart.notes.map((found) => Math.round(found.midi))
    )
    assert.includeMembers(
      up.notes.map((found) => Math.round(found.midi)),
      [59, 62, 66]
    )
    assert.closeTo(up.low, chart.low + 2, 1e-9)
    assert.closeTo(up.high, chart.high + 2, 1e-9)
    assert.strictEqual(up.tuning, chart.tuning)
    assert.strictEqual(up.lines, chart.lines)
  })

  it("is what @karaoke/dsp's stage and scorer read", () => {
    const chart = chartFor(videoId, chartOf(track, [lyric(0.5, "One more time")]), 0)
    assert.strictEqual(linesAt(chart, 1).current, 0)
    const scorer = new Scorer(chart)
    assert.strictEqual(scorer.summary().lines, 1)
  })
})

describe("the kept chart", () => {
  it("is used while current, and made again when its version or missing lyrics are old", () => {
    const chart = chartOf(
      {
        frameRate: 100,
        midi: Float32Array.from({ length: 50 }, () => 60),
        rms: Float32Array.from({ length: 50 }, () => 0.1)
      },
      null
    )
    const madeAt = 1_000
    assert.deepStrictEqual(keptChart(chartText(chart, true, madeAt), madeAt + 10 * LYRICS_RETRY_MS), Option.some(chart))
    assert.isTrue(Option.isSome(keptChart(chartText(chart, false, madeAt), madeAt + LYRICS_RETRY_MS - 1)))
    assert.isTrue(Option.isNone(keptChart(chartText(chart, false, madeAt), madeAt + LYRICS_RETRY_MS)))
    const old = JSON.stringify({ ...JSON.parse(chartText(chart, true, madeAt)), version: CHART_VERSION + 1 })
    assert.isTrue(Option.isNone(keptChart(old, madeAt)))
    assert.isTrue(Option.isNone(keptChart("not json", madeAt)))
  })

  it("is made again when it has no lyrics and the lyrics matcher has changed since", () => {
    const chart = chartOf(
      {
        frameRate: 100,
        midi: Float32Array.from({ length: 50 }, () => 60),
        rms: Float32Array.from({ length: 50 }, () => 0.1)
      },
      null
    )
    const madeAt = 1_000
    const older = (hasLyrics: boolean, matcher: number | undefined) =>
      JSON.stringify({ ...JSON.parse(chartText(chart, hasLyrics, madeAt)), matcher })
    assert.isTrue(Option.isNone(keptChart(older(false, MATCHER_VERSION - 1), madeAt + 1)))
    assert.isTrue(Option.isNone(keptChart(older(false, undefined), madeAt + 1)))
    assert.isTrue(Option.isSome(keptChart(older(true, undefined), madeAt + 1)))
    assert.isTrue(Option.isSome(keptChart(chartText(chart, false, madeAt), madeAt + 1)))
  })

  it.effect("is made from the track's pitch.json and the lyrics, kept, and made again only when it must", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-chart-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cache = makeKaraokeCache(fs, path, directory, 1e9)
      const videoId = "fJ9rUzIMcZQ"
      const song = sing([
        [Number.NaN, 0.5],
        [57, 0.6],
        [60, 0.4],
        [Number.NaN, 0.3],
        [64, 0.8],
        [Number.NaN, 0.4]
      ])

      let asked = 0
      let lyricsDown = true
      const store = makeChartStore(
        cache,
        () =>
          Effect.suspend(() => {
            asked++
            return lyricsDown
              ? Effect.fail("LrclibError: offline")
              : Effect.succeed(Option.some([lyric(0.5, "One more"), lyric(1.8, "time")]))
          }),
        () => 5_000
      )

      // No track yet: no chart.
      assert.isTrue(Option.isNone(yield* store.chart(videoId)))
      mkdirSync(cache.partFolder(videoId))
      writeFileSync(
        join(cache.partFolder(videoId), PITCH_FILE),
        pitchTrackText(pitchTrack(song.left, song.right, RATE))
      )
      yield* cache.keep(videoId, 1, "cpu")

      // LRCLIB down: the notes now, the lyrics next time.
      const notesOnly = yield* store.chart(videoId)
      assert.deepStrictEqual(
        Option.map(notesOnly, (chart) => [chart.notes.length, chart.lines.length]),
        Option.some([3, 0])
      )
      assert.isFalse(yield* fs.exists(join(directory, videoId, CHART_FILE)))

      lyricsDown = false
      const full = yield* store.chart(videoId)
      assert.deepStrictEqual(
        Option.map(full, (chart) => chart.lines.map((line) => line.words.map((word) => word.text))),
        Option.some([["One", "more"], ["time"]])
      )
      assert.strictEqual(asked, 2)
      // Kept: answered from chart.json, without asking for the lyrics again.
      const kept = readFileSync(join(directory, videoId, CHART_FILE), "utf8")
      assert.deepStrictEqual(yield* store.chart(videoId), full)
      assert.strictEqual(asked, 2)
      assert.deepStrictEqual(keptChart(kept, 5_000), full)
      // Made again when asked to (its letters were heard again), though one is kept.
      assert.deepStrictEqual(yield* store.remake(videoId), full)
      assert.strictEqual(asked, 3)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("tracks an old track's pitch again before charting it, and charts the old one if that fails", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-repitch-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cache = makeKaraokeCache(fs, path, directory, 1e9)
      const song = sing([
        [Number.NaN, 0.3],
        [60, 0.6],
        [Number.NaN, 0.3]
      ])
      const yin = pitchTrack(song.left, song.right, RATE)
      const keepTrack = (videoId: string) =>
        Effect.gen(function* () {
          mkdirSync(cache.partFolder(videoId))
          writeFileSync(join(cache.partFolder(videoId), PITCH_FILE), pitchTrackText(yin))
          yield* cache.keep(videoId, 1, "cpu")
        })
      const repitched: Array<string> = []
      const store = makeChartStore(
        cache,
        () => Effect.succeed(Option.none()),
        () => 5_000,
        (videoId) =>
          Effect.suspend(() => {
            repitched.push(videoId)
            if (videoId === "brokenTrack") return Effect.fail("no model")
            // The new tracker hears the note a fifth up, so the chart shows which track it came from.
            const heard: PitchTrack = { ...yin, midi: yin.midi.map((midi) => midi + 7), tracker: PITCH_TRACKER }
            return Effect.sync(() => writeFileSync(join(directory, videoId, PITCH_FILE), pitchTrackText(heard)))
          })
      )

      yield* keepTrack("fJ9rUzIMcZQ")
      const chart = yield* store.chart("fJ9rUzIMcZQ")
      assert.deepStrictEqual(
        Option.map(chart, (made) => made.notes.map((found) => Math.round(found.midi))),
        Option.some([67])
      )
      const kept = pitchTrackOf(readFileSync(join(directory, "fJ9rUzIMcZQ", PITCH_FILE), "utf8"))
      assert.strictEqual(Option.getOrNull(kept)?.tracker, PITCH_TRACKER)
      // Kept: not tracked again.
      yield* store.chart("fJ9rUzIMcZQ")
      assert.deepStrictEqual(repitched, ["fJ9rUzIMcZQ"])

      yield* keepTrack("brokenTrack")
      const fallback = yield* store.chart("brokenTrack")
      assert.deepStrictEqual(
        Option.map(fallback, (made) => made.notes.map((found) => Math.round(found.midi))),
        Option.some([60])
      )
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
