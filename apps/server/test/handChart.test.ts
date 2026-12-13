import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Option, Path } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Catalog } from "../src/catalog/index.ts"
import { makeKaraokeCache } from "../src/karaoke/cache.ts"
import type { SongChart } from "../src/karaoke/chart.ts"
import { CHART_FILE, makeChartStore, PITCH_FILE } from "../src/karaoke/charts.ts"
import {
  type HandChartEntry,
  handChartCandidates,
  handChartIndexOf,
  handChartOf,
  misfitOf
} from "../src/karaoke/handChart.ts"
import { HandCharts } from "../src/karaoke/handCharts.ts"
import { type PitchTrack, pitchTrackText } from "../src/karaoke/track.ts"
import { readUltrastar } from "../src/karaoke/ultrastar.ts"

/** Beats a second at BPM 300: a beat is 0.05 s. */
const BEAT = 0.05

interface Sung {
  readonly at: number
  readonly length: number
  readonly pitch: number
  readonly syllable: string
}

/** An UltraStar chart of `lines` of notes, its first note `gapSeconds` into its copy. */
const ultrastar = (lines: ReadonlyArray<ReadonlyArray<Sung>>, gapSeconds: number, creator = "Charter") =>
  [
    "#ARTIST:Some Band",
    "#TITLE:Some Song",
    `#CREATOR:${creator}`,
    "#BPM:300",
    `#GAP:${gapSeconds * 1000}`,
    ...lines.flatMap((line, index) => [
      ...(index === 0 ? [] : [`- ${(line[0]?.at ?? 0) - 2}`]),
      ...line.map((note) => `: ${note.at} ${note.length} ${note.pitch} ${note.syllable}`)
    ]),
    "E"
  ].join("\n")

/** A made-up tune: four lines of ten notes, pitches from a fixed walk. */
const tune = (seed: number): Array<Array<Sung>> => {
  let state = seed
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
  const lines: Array<Array<Sung>> = []
  let at = 0
  for (let line = 0; line < 4; line++) {
    const notes: Array<Sung> = []
    for (let i = 0; i < 10; i++) {
      const length = 6 + Math.floor(next() * 6)
      notes.push({ at, length, pitch: Math.floor(next() * 14) - 5, syllable: i % 2 === 0 ? ` la${i}` : `la${i}` })
      at += length + 2
    }
    lines.push(notes)
    at += 30
  }
  return lines
}

/** The vocals singing `lines` from `startSeconds` into our copy, `tuning` off concert pitch. */
const sung = (lines: ReadonlyArray<ReadonlyArray<Sung>>, startSeconds: number, tuning: number): PitchTrack => {
  const frameRate = 100
  const frames = Math.ceil((startSeconds + 40) * frameRate)
  const midi = new Float32Array(frames).fill(Number.NaN)
  const rms = new Float32Array(frames)
  for (const note of lines.flat()) {
    const from = Math.round((startSeconds + note.at * BEAT) * frameRate)
    const to = Math.round((startSeconds + (note.at + note.length) * BEAT) * frameRate)
    for (let t = from; t < to; t++) {
      midi[t] = note.pitch + 60 + tuning
      rms[t] = 0.1
    }
  }
  return { frameRate, midi, rms }
}

describe("readUltrastar", () => {
  it("reads words with their ends and lines, carries held syllables on, and keeps the header", () => {
    const human = readUltrastar(
      [
        "#CREATOR:Someone",
        "#BPM:300",
        "#GAP:1000",
        ": 0 4 0 Hel",
        ": 4 4 2 lo ",
        ": 8 4 0 ~",
        "- 14",
        ": 16 4 4 world"
      ].join("\n")
    )
    assert.strictEqual(human.header.get("CREATOR"), "Someone")
    assert.deepStrictEqual(
      human.words.map((word) => [word.text, word.start, Number(word.end.toFixed(2)), word.line]),
      [
        ["Hello", 1, 1.4, 0],
        ["world", 1.8, 2, 1]
      ]
    )
    assert.strictEqual(human.notes.length, 4)
  })

  it("reads the first part of a duet, or every part where it doesn't sing over another", () => {
    const duet = [
      "#BPM:300",
      "P1",
      ": 0 10 0 one",
      "- 20",
      ": 40 10 0 three",
      "P2",
      ": 20 10 5 two",
      "- 35",
      ": 45 10 5 over",
      "E"
    ].join("\n")
    assert.deepStrictEqual(
      readUltrastar(duet).words.map((word) => word.text),
      ["one", "three"]
    )
    const all = readUltrastar(duet, { parts: "all" })
    assert.deepStrictEqual(
      all.words.map((word) => word.text),
      ["one", "two", "three"]
    )
    assert.deepStrictEqual(
      all.notes.map((note) => note.midi),
      [60, 65, 60]
    )
  })
})

describe("handChartCandidates", () => {
  const index: ReadonlyArray<HandChartEntry> = handChartIndexOf([
    { id: "journey-dont-stop-believin", artist: "Journey", title: "Don't Stop Believing", video: "other" },
    { id: "exact", artist: "Someone Else", title: "Another Title", video: "mM3Vmn4pdog" },
    { id: "cover", artist: "Glee Cast", title: "Don't Stop Believin'", video: "x" },
    { id: "live", artist: "Journey", title: "Don't Stop Believin' (Live)", video: "y" },
    { broken: true }
  ])

  it("puts the chart of the song's very video first, then charts of the same title by the same artist", () => {
    assert.deepStrictEqual(
      handChartCandidates(index, "mM3Vmn4pdog", {
        title: "Journey - Don't Stop Believin' (Official Audio)",
        artist: "Journey"
      }).map((entry) => entry.id),
      ["exact", "journey-dont-stop-believin"]
    )
  })

  it("finds none for a song it has no chart of", () => {
    assert.deepStrictEqual(handChartCandidates(index, "zzzzzzzzzzz", { title: "Creep", artist: "Radiohead" }), [])
  })
})

describe("handChartOf", () => {
  const lines = tune(7)

  it("lines a chart up with our copy, in the recording's tuning, and keeps its lines, words and maker", () => {
    // Our copy starts 2.5 s later than the chart's and sits 0.2 of a semitone sharp.
    const verdict = handChartOf(ultrastar(lines, 1), sung(lines, 3.5, 0.2))
    assert.strictEqual(verdict._tag, "Fits")
    if (verdict._tag !== "Fits") return
    const chart = verdict.chart
    assert.strictEqual(chart.madeBy, "Charter")
    assert.strictEqual(chart.notes.length, 40)
    assert.closeTo(chart.notes[0]?.startSeconds ?? 0, 3.5, 0.02)
    assert.closeTo(chart.notes[0]?.midi ?? 0, (lines[0]?.[0]?.pitch ?? 0) + 60.2, 0.05)
    assert.closeTo(chart.tuning, 0.2, 0.01)
    assert.strictEqual(chart.lines.length, 4)
    assert.deepStrictEqual(
      chart.lines.map((line) => line.noteCount),
      [10, 10, 10, 10]
    )
    assert.strictEqual(chart.lines[0]?.words.length, 5)
    assert.strictEqual(chart.lines[0]?.words[0]?.text, "la0la1")
  })

  it("turns down a chart of another song", () => {
    const verdict = handChartOf(ultrastar(lines, 1), sung(tune(99), 1, 0))
    assert.strictEqual(verdict._tag, "Misfit")
  })

  it("says why a fit is too poor to play", () => {
    const good = { agree: 0.6, goodWindows: 0.8, kept: 1, notes: 300 }
    assert.isTrue(Option.isNone(misfitOf(good)))
    assert.isTrue(Option.isSome(misfitOf({ ...good, agree: 0.3 })))
    assert.isTrue(Option.isSome(misfitOf({ ...good, goodWindows: 0.2 })))
    assert.isTrue(Option.isSome(misfitOf({ ...good, kept: 0.5 })))
    assert.isTrue(Option.isSome(misfitOf({ ...good, notes: 5 })))
  })
})

describe("the chart store with hand-made charts", () => {
  const handMade: SongChart = {
    tuning: 0,
    low: 60,
    high: 64,
    notes: [{ startSeconds: 1, endSeconds: 2, midi: 60 }],
    lines: [
      {
        startSeconds: 1,
        endSeconds: 2,
        words: [{ startSeconds: 1, endSeconds: 2, text: "hi" }],
        firstNote: 0,
        noteCount: 1
      }
    ],
    madeBy: "Charter"
  }

  it.effect(
    "plays a song from a hand-made chart, and charts from the vocals, unkept, when they can't be looked up",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-hand-"))),
          (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
        )
        const cache = makeKaraokeCache(yield* FileSystem.FileSystem, yield* Path.Path, directory, 1e9)
        const videoId = "fJ9rUzIMcZQ"
        mkdirSync(cache.partFolder(videoId))
        writeFileSync(join(cache.partFolder(videoId), PITCH_FILE), pitchTrackText(sung(tune(3), 1, 0)))
        yield* cache.keep(videoId, 1, "cpu")

        let asked = 0
        let lyricsAsked = 0
        let down = true
        const store = makeChartStore(
          cache,
          () => Effect.sync(() => lyricsAsked++).pipe(Effect.as(Option.none())),
          () => 5_000,
          undefined,
          undefined,
          () =>
            Effect.suspend(() => {
              asked++
              return down ? Effect.fail("offline") : Effect.succeed(Option.some(handMade))
            })
        )
        // Looked up, failing: charted from the vocals, and not kept.
        const fromVocals = Option.getOrThrow(yield* store.chart(videoId))
        assert.isUndefined(fromVocals.madeBy)
        assert.isTrue(Option.isNone(yield* cache.readText(videoId, CHART_FILE)))
        // Back up: the hand-made chart, kept, and the lyrics never asked for.
        down = false
        lyricsAsked = 0
        const fromHand = Option.getOrThrow(yield* store.chart(videoId))
        assert.strictEqual(fromHand.madeBy, "Charter")
        assert.deepStrictEqual(fromHand.lines[0]?.words[0]?.text, "hi")
        assert.strictEqual(lyricsAsked, 0)
        const asks = asked
        assert.strictEqual(Option.getOrThrow(yield* store.chart(videoId)).madeBy, "Charter")
        assert.strictEqual(asked, asks)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("HandCharts", () => {
  const index = [
    { id: "journey-dont-stop-believin", artist: "Journey", title: "Don't Stop Believin'", video: "nope" },
    { id: "queen-bohemian-rhapsody", artist: "Queen", title: "Bohemian Rhapsody", video: "BSTsnWoslP4" }
  ]

  it.effect("fetches the index once and the charts that may be a catalog song", () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const client = HttpClient.make((request, url) =>
        Effect.sync(() => {
          asked.push(url.pathname)
          const body = url.pathname.endsWith("/index.json")
            ? JSON.stringify(index)
            : url.pathname.endsWith("/journey-dont-stop-believin.txt")
              ? "#TITLE:Don't Stop Believin'"
              : null
          return HttpClientResponse.fromWeb(request, new Response(body, { status: body === null ? 404 : 200 }))
        })
      )
      const charts = yield* HandCharts.pipe(
        Effect.provide(
          HandCharts.layer.pipe(
            Layer.provide(Catalog.layerMemory),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client))
          )
        )
      )
      const found = yield* charts.candidates("mM3Vmn4pdog")
      assert.deepStrictEqual(
        found.map((file) => [file.entry.id, file.text]),
        [["journey-dont-stop-believin", "#TITLE:Don't Stop Believin'"]]
      )
      // A chart the index has but the server doesn't: the lookup fails, to be tried again.
      assert.isTrue((yield* Effect.result(charts.candidates("BSTsnWoslP4")))._tag === "Failure")
      assert.deepStrictEqual(yield* charts.candidates("aaaaaaaaaaa"), [])
      assert.strictEqual(asked.filter((pathname) => pathname.endsWith("/index.json")).length, 1)
    })
  )
})
