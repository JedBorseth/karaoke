import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Option, Path } from "effect"
import { makeKaraokeCache } from "../src/karaoke/cache.ts"
import { chartOf, notesOf } from "../src/karaoke/chart.ts"
import { makeChartStore, PITCH_FILE } from "../src/karaoke/charts.ts"
import { LABELS, type Letters } from "../src/karaoke/letters.ts"
import {
  type HeardNotes,
  heardNotesFrom,
  heardNotesOf,
  heardNotesText,
  NOTE_FEATURES,
  NOTE_MODEL_PATH,
  NOTES_FILE,
  noteFeatures,
  noteSourceOf,
  notesFrom
} from "../src/karaoke/noteModel.ts"
import { hearNotes } from "../src/karaoke/noteOnnx.ts"
import { type PitchTrack, pitchTrackText } from "../src/karaoke/track.ts"

/*
 * A song made up by `scripts/notes/export.py`, with what the Python side
 * (which the model was trained with) makes of it: the features, the model's
 * answers through ONNX Runtime, and the notes read off them.
 */
interface Fixture {
  readonly frameRate: number
  readonly cents: ReadonlyArray<number | null>
  readonly rms: ReadonlyArray<number>
  readonly lettersFrameRate: number
  readonly letterSteps: ReadonlyArray<ReadonlyArray<number>>
  readonly features: ReadonlyArray<ReadonlyArray<number>>
  readonly heard: ReadonlyArray<ReadonlyArray<number>>
  readonly notes: ReadonlyArray<readonly [number, number, number]>
}
const fixture: Fixture = JSON.parse(readFileSync(new URL("./fixtures/noteModel.json", import.meta.url), "utf8"))

const track: PitchTrack = {
  frameRate: fixture.frameRate,
  midi: Float32Array.from(fixture.cents, (cents) => (cents === null ? Number.NaN : cents / 100)),
  rms: Float32Array.from(fixture.rms, (value) => value / 1e6),
  tracker: "swiftf0"
}
const letters: Letters = {
  frameRate: fixture.lettersFrameRate,
  frames: fixture.letterSteps.length,
  logProbs: Float32Array.from(fixture.letterSteps.flat(), (step) => -step / 8)
}
const column = (k: number) => Float32Array.from(fixture.heard, (row) => row[k] ?? 0)
const heard: HeardNotes = { frameRate: fixture.frameRate, onset: column(0), active: column(1), above: column(2) }

/** What a model sure of one note from `from` to `to` (frames) would answer. */
const sure = (frames: number, notes: ReadonlyArray<readonly [number, number, number]>): HeardNotes => {
  const onset = new Float32Array(frames)
  const active = new Float32Array(frames)
  const above = new Float32Array(frames)
  for (const [from, to, up] of notes) {
    onset[from - 1] = 0.3
    onset[from] = 0.9
    onset[from + 1] = 0.3
    active.fill(1, from, to)
    above.fill(up, from, to)
  }
  return { frameRate: 62.5, onset, active, above }
}

const held = (frames: number, notes: ReadonlyArray<readonly [number, number, number]>): PitchTrack => {
  const midi = new Float32Array(frames).fill(Number.NaN)
  const rms = new Float32Array(frames).fill(0.001)
  for (const [from, to, pitch] of notes) {
    midi.fill(pitch, from, to)
    rms.fill(0.1, from, to)
  }
  return { frameRate: 62.5, midi, rms, tracker: "swiftf0" }
}

describe("the note model's features", () => {
  it("are the ones the model was trained on", () => {
    const features = noteFeatures(track, letters)
    assert.strictEqual(features.length, track.midi.length * NOTE_FEATURES)
    assert.strictEqual(fixture.features[0]?.length, NOTE_FEATURES)
    let worst = 0
    fixture.features.forEach((row, t) => {
      row.forEach((value, k) => {
        worst = Math.max(worst, Math.abs(value - (features[t * NOTE_FEATURES + k] ?? Number.NaN)))
      })
    })
    assert.isBelow(worst, 1e-4)
  })

  it("hear a blank in every frame of a song without letters", () => {
    const features = noteFeatures(track, null)
    for (let t = 0; t < track.midi.length; t += 37) {
      assert.deepStrictEqual(
        Array.from(features.subarray(t * NOTE_FEATURES + 10, (t + 1) * NOTE_FEATURES)),
        [1, 0, 0, 0, 0]
      )
    }
  })

  it("say the same of a song in another key, or louder", () => {
    const moved: PitchTrack = { ...track, midi: track.midi.map((midi) => midi + 5), rms: track.rms.map((v) => v * 3) }
    const a = noteFeatures(track, letters)
    const b = noteFeatures(moved, letters)
    let worst = 0
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs((a[i] ?? 0) - (b[i] ?? 0)))
    assert.isBelow(worst, 1e-4)
  })
})

describe("the notes read off the note model", () => {
  it("are the ones the training side reads off the same answers", () => {
    const notes = notesFrom(heard, track)
    assert.strictEqual(notes.length, fixture.notes.length)
    assert.isAbove(notes.length, 3)
    notes.forEach((note, i) => {
      const [start, end, midi] = fixture.notes[i] ?? [0, 0, 0]
      assert.closeTo(note.startSeconds, start, 1e-3)
      assert.closeTo(note.endSeconds, end, 1e-3)
      assert.closeTo(note.midi, midi, 1e-2)
    })
  })

  it("start a note at each peak, between frames, and end it where it stops sounding or the next starts", () => {
    const song = held(200, [
      [20, 60, 60],
      [60, 90, 62],
      [120, 150, 64]
    ])
    const notes = notesFrom(
      sure(200, [
        [20, 60, 0],
        [60, 90, 0],
        [120, 150, 0]
      ]),
      song
    )
    assert.deepStrictEqual(
      notes.map((note) => [note.startSeconds, note.endSeconds, note.midi]),
      [
        [20 / 62.5, 60 / 62.5, 60],
        [60 / 62.5, 90 / 62.5, 62],
        [120 / 62.5, 150 / 62.5, 64]
      ]
    )
    // A peak leaning to one side starts the note between the frames.
    const leaning = sure(200, [[20, 60, 0]])
    leaning.onset[21] = 0.8
    const [late] = notesFrom(leaning, song)
    assert.isAbove(late?.startSeconds ?? 0, 20 / 62.5)
    assert.isBelow(late?.startSeconds ?? 1, 20.5 / 62.5 + 1e-9)
  })

  it("puts a note where the model says it sits, above the scoop into it", () => {
    const song = held(100, [[20, 60, 60]])
    // The voice scoops up from two semitones below over the note's first half.
    for (let t = 20; t < 40; t++) song.midi[t] = 58 + (t - 20) / 10
    const told = sure(100, [[20, 60, 0]])
    for (let t = 20; t < 40; t++) told.above[t] = 60 - (song.midi[t] ?? 0)
    assert.closeTo(notesFrom(told, song)[0]?.midi ?? 0, 60, 1e-4)
  })

  it("drops a note too short to sing, and one the voice has no pitch in", () => {
    const song = held(200, [[20, 60, 60]])
    const notes = notesFrom(
      sure(200, [
        [20, 60, 0],
        [100, 102, 0],
        [140, 170, 0]
      ]),
      song
    )
    assert.strictEqual(notes.length, 1)
  })

  it("come back from notes.json, unless another track, other letters or another model was heard", () => {
    const source = noteSourceOf(track, letters)
    const text = heardNotesText(heard, source)
    const back = Option.getOrThrow(heardNotesFrom(text, source))
    assert.strictEqual(back.onset.length, heard.onset.length)
    for (let t = 0; t < heard.onset.length; t++) {
      assert.closeTo(back.onset[t] ?? 0, heard.onset[t] ?? 0, 0.5 / 255 + 1e-6)
      assert.closeTo(back.active[t] ?? 0, heard.active[t] ?? 0, 0.5 / 255 + 1e-6)
      assert.closeTo(back.above[t] ?? 0, Math.max(-4, Math.min(4, heard.above[t] ?? 0)), 2 / 127 + 1e-6)
    }
    const repitched: PitchTrack = { ...track, midi: track.midi.map((midi) => midi + 1) }
    assert.isTrue(Option.isNone(heardNotesFrom(text, noteSourceOf(repitched, letters))))
    assert.isTrue(Option.isNone(heardNotesFrom(text, noteSourceOf(track, null))))
    assert.isTrue(Option.isNone(heardNotesFrom(text.replace('"notes-', '"other-'), source)))
    assert.isTrue(Option.isNone(heardNotesFrom("{}", source)))
  })
})

describe("the note model itself", () => {
  it.effect("answers through ONNX Runtime what it answered when it was exported", () =>
    Effect.gen(function* () {
      const answered = yield* hearNotes(NOTE_MODEL_PATH, track, letters, 1)
      assert.strictEqual(answered.onset.length, track.midi.length)
      let worst = 0
      fixture.heard.forEach(([onset = 0, active = 0, above = 0], t) => {
        worst = Math.max(
          worst,
          Math.abs(onset - (answered.onset[t] ?? 0)),
          Math.abs(active - (answered.active[t] ?? 0)),
          // Kept a byte each: `above` to 4 semitones / 127.
          Math.abs(Math.max(-4, Math.min(4, above)) - (answered.above[t] ?? 0)) / 4
        )
      })
      assert.isBelow(worst, 0.5 / 255 + 2e-3)
    })
  )

  it("keeps its answers a byte each", () => {
    const kept = heardNotesOf(Float32Array.of(0.5, 1.2, 0.3, -0.1, 0.25, -9), 62.5)
    assert.deepStrictEqual(Array.from(kept.onset), [Math.fround(128 / 255), 0])
    assert.deepStrictEqual(Array.from(kept.active), [1, Math.fround(64 / 255)])
    assert.closeTo(kept.above[0] ?? 0, 0.3, 2 / 127)
    assert.strictEqual(kept.above[1], -4)
  })
})

describe("a chart with the note model's notes", () => {
  const song = held(400, [
    [50, 100, 60],
    [100, 150, 60],
    [200, 260, 64]
  ])
  // One pitch held across two syllables: the rules hear one note, the model was told two.
  const told = sure(400, [
    [50, 100, 0],
    [100, 150, 0],
    [200, 260, 0]
  ])

  it("takes its notes from the model when it heard the song, else from the rules", () => {
    assert.strictEqual(notesOf(song).length, 2)
    assert.strictEqual(chartOf(song, null).notes.length, 2)
    const chart = chartOf(song, null, null, told)
    assert.deepStrictEqual(
      chart.notes.map((note) => [note.startSeconds, note.endSeconds, note.midi]),
      [
        [0.8, 1.6, 60],
        [1.6, 2.4, 60],
        [3.2, 4.16, 64]
      ]
    )
    assert.strictEqual(chart.low, 60)
    assert.strictEqual(chart.high, 64)
  })

  it.effect(
    "has them heard when it is made, hears them again for another pitch track, and falls back to the rules",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-notes-"))),
          (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
        )
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const cache = makeKaraokeCache(fs, path, directory, 1e9)
        const videoId = "fJ9rUzIMcZQ"
        mkdirSync(cache.partFolder(videoId))
        writeFileSync(join(cache.partFolder(videoId), PITCH_FILE), pitchTrackText(song))
        yield* cache.keep(videoId, 1, "cpu")

        let runs = 0
        let broken = false
        const store = makeChartStore(
          cache,
          () => Effect.succeed(Option.none()),
          () => 5_000,
          undefined,
          // The note runner's stand-in: writes what the model was told, for the track as it is now.
          () =>
            Effect.suspend(() => {
              runs++
              if (broken) return Effect.fail("exit 1")
              const now = Option.getOrThrow(
                Option.flatMap(Option.some(readFileSync(join(directory, videoId, PITCH_FILE), "utf8")), (text) =>
                  Option.some(JSON.parse(text) as { readonly cents: ReadonlyArray<number | null> })
                )
              )
              const current: PitchTrack = {
                ...song,
                midi: Float32Array.from(now.cents, (cents) => (cents === null ? Number.NaN : cents / 100))
              }
              writeFileSync(join(directory, videoId, NOTES_FILE), heardNotesText(told, noteSourceOf(current, null)))
              return Effect.void
            })
        )
        assert.strictEqual(Option.getOrThrow(yield* store.remake(videoId)).notes.length, 3)
        assert.strictEqual(runs, 1)
        // Kept: the same track is not heard again.
        assert.strictEqual(Option.getOrThrow(yield* store.remake(videoId)).notes.length, 3)
        assert.strictEqual(runs, 1)
        // Another pitch track: what was heard is no good for it.
        const higher: PitchTrack = { ...song, midi: song.midi.map((midi) => midi + 2) }
        writeFileSync(join(directory, videoId, PITCH_FILE), pitchTrackText(higher))
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.remake(videoId)).notes.map((note) => note.midi),
          [62, 62, 66]
        )
        assert.strictEqual(runs, 2)
        // The runner failing is never a reason to lose the chart: the rules' notes.
        broken = true
        writeFileSync(join(directory, videoId, PITCH_FILE), pitchTrackText(song))
        assert.strictEqual(Option.getOrThrow(yield* store.remake(videoId)).notes.length, 2)
        assert.strictEqual(runs, 3)
      }).pipe(Effect.provide(NodeServices.layer))
  )
})

// The letters' labels the features read by name: a change there must be made here too.
describe("the letters the features read", () => {
  it("are where the model was trained to find them", () => {
    assert.strictEqual(LABELS.join(""), "-|ETAONIHSRDLUMWCFGYPBVK'XJQZ")
  })
})
