// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { spawnSync } from "node:child_process"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Loudness as LoudnessSchema } from "@karaoke/api"
import { Effect, FileSystem, Layer, Option, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  gainFor,
  Loudness,
  MAX_BOOST_DB,
  MAX_CUT_DB,
  parseEbur128Summary,
  toLoudness
} from "../src/analysis/loudness.ts"

/** The end of ffmpeg 7's log for `ebur128=peak=true:framelog=verbose`. */
const summary = (integrated: string, peak: string) => `
Input #0, wav, from 'sine.wav':
  Duration: 00:00:02.00, bitrate: 705 kb/s
[Parsed_ebur128_0 @ 0x7fed7c004700] Summary:

  Integrated loudness:
    I:         ${integrated} LUFS
    Threshold: -31.8 LUFS

  Loudness range:
    LRA:         0.0 LU
    Threshold:   0.0 LUFS
    LRA low:     0.0 LUFS
    LRA high:    0.0 LUFS

  True peak:
    Peak:       ${peak} dBFS
[out#0/null @ 0x563888900cc0] video:0KiB audio:172KiB subtitle:0KiB
`

const Ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg"
const hasFfmpeg = spawnSync(Ffmpeg, ["-version"]).status === 0

const LiveLayer = Loudness.layer.pipe(Layer.provideMerge(NodeServices.layer))

/** A 2-second 440 Hz sine, written to a new temporary directory that goes away with the test. */
const makeSineWave = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const dir = yield* fs.makeTempDirectoryScoped()
  const file = `${dir}/sine.wav`
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(Ffmpeg, ["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-y", file])
  )
  assert.strictEqual(exitCode, 0)
  return file
})

describe("reading ffmpeg's ebur128 summary", () => {
  it("finds the integrated loudness and the true peak", () => {
    assert.deepStrictEqual(
      parseEbur128Summary(summary("-17.4", "-2.3")),
      Option.some({ integratedLufs: -17.4, truePeakDbtp: -2.3 })
    )
    assert.deepStrictEqual(
      parseEbur128Summary(summary("-7.9", "1.2")),
      Option.some({ integratedLufs: -7.9, truePeakDbtp: 1.2 })
    )
  })

  it("keeps a silent track's missing peak", () => {
    assert.deepStrictEqual(
      parseEbur128Summary(summary("-70.0", "-inf")),
      Option.some({
        integratedLufs: -70,
        truePeakDbtp: Number.NEGATIVE_INFINITY
      })
    )
  })

  it("finds nothing in a log without a summary", () => {
    assert.deepStrictEqual(parseEbur128Summary("ffmpeg exited"), Option.none())
  })
})

describe("gainFor", () => {
  it("brings a loud track down to the target loudness, whatever its peaks", () => {
    assert.strictEqual(gainFor({ integratedLufs: -8, truePeakDbtp: 1.5 }), -6)
  })

  it("never turns a loud track down more than the most", () => {
    assert.strictEqual(gainFor({ integratedLufs: 10, truePeakDbtp: 2 }), -MAX_CUT_DB)
  })

  it("brings a quiet track up only as far as its peaks allow", () => {
    // Room for all of it.
    assert.strictEqual(gainFor({ integratedLufs: -18, truePeakDbtp: -8 }), 4)
    // Peaks at -3 dBTP leave 2 dB under the -1 dBTP ceiling.
    assert.strictEqual(gainFor({ integratedLufs: -18, truePeakDbtp: -3 }), 2)
    // Peaks already past the ceiling: left as it is, never turned down.
    assert.strictEqual(gainFor({ integratedLufs: -18, truePeakDbtp: 0.4 }), 0)
  })

  it("never turns a very quiet track up more than the most", () => {
    assert.strictEqual(gainFor({ integratedLufs: -40, truePeakDbtp: -30 }), MAX_BOOST_DB)
  })

  it("leaves silence alone", () => {
    assert.strictEqual(gainFor({ integratedLufs: -70, truePeakDbtp: Number.NEGATIVE_INFINITY }), 0)
  })

  it("never returns negative zero", () => {
    assert.isFalse(Object.is(gainFor({ integratedLufs: -13.96, truePeakDbtp: -2 }), -0))
  })
})

describe("toLoudness", () => {
  it("reports a missing peak as null", () => {
    assert.deepStrictEqual(toLoudness({ integratedLufs: -21.8, truePeakDbtp: -18.1 }), {
      integratedLufs: -21.8,
      truePeakDbtp: -18.1,
      gainDb: 7.8
    })
    assert.deepStrictEqual(toLoudness({ integratedLufs: -70, truePeakDbtp: Number.NEGATIVE_INFINITY }), {
      integratedLufs: -70,
      truePeakDbtp: null,
      gainDb: 0
    })
  })
})

describe("Loudness service", () => {
  it.skipIf(!hasFfmpeg)("measures a file with ffmpeg, then reads its measurement from the cache beside it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const file = yield* makeSineWave
        const loudness = yield* Loudness

        // The sine source is 18 dB below full scale, so it is quiet: turned up
        // all the way to -14 LUFS, its peak leaving room for far more.
        const measured = yield* loudness.measure(file)
        assert.closeTo(measured.integratedLufs, -21.8, 1)
        assert.closeTo(measured.truePeakDbtp ?? Number.NaN, -18.1, 1)
        assert.closeTo(measured.gainDb, 7.8, 1)

        // The cache file written beside the audio decodes as the Loudness schema.
        const cache = `${file}.loudness.json`
        const written = Schema.decodeUnknownSync(Schema.fromJsonString(LoudnessSchema))(yield* fs.readFileString(cache))
        assert.deepStrictEqual(written, measured)

        // A measurement beside the file is used as it is, without running ffmpeg again.
        const cached = '{"integratedLufs":-7.9,"truePeakDbtp":1.2}'
        yield* fs.writeFileString(cache, cached)
        assert.deepStrictEqual(yield* loudness.measure(file), { integratedLufs: -7.9, truePeakDbtp: 1.2, gainDb: -6.1 })
        assert.strictEqual(yield* fs.readFileString(cache), cached)
      }).pipe(Effect.scoped, Effect.provide(LiveLayer))
    )
  )

  it.skipIf(!hasFfmpeg)("measures again when the cached measurement cannot be read", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const file = yield* makeSineWave
        const loudness = yield* Loudness
        const cache = `${file}.loudness.json`

        yield* fs.writeFileString(cache, '{"integratedLufs":"loud"}')
        const measured = yield* loudness.measure(file)
        assert.closeTo(measured.integratedLufs, -21.8, 1)
        assert.notStrictEqual(yield* fs.readFileString(cache), '{"integratedLufs":"loud"}')
      }).pipe(Effect.scoped, Effect.provide(LiveLayer))
    )
  )

  it.skipIf(!hasFfmpeg)("fails with LoudnessError for a file ffmpeg cannot read", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const loudness = yield* Loudness
        const dir = yield* fs.makeTempDirectoryScoped()

        const error = yield* loudness.measure(`${dir}/missing.wav`).pipe(Effect.flip)
        assert.strictEqual(error._tag, "LoudnessError")
        assert.include(error.message, "ffmpeg exited")
      }).pipe(Effect.scoped, Effect.provide(LiveLayer))
    )
  )

  it.effect("fails with LoudnessError when ffmpeg is not installed", () =>
    Effect.gen(function* () {
      const loudness = yield* Loudness
      const error = yield* loudness.measure("missing.wav").pipe(Effect.flip)
      assert.strictEqual(error._tag, "LoudnessError")
      assert.include(error.message, "ffmpeg is not installed")
    }).pipe(Effect.provide(Loudness.makeLayer("definitely-not-ffmpeg").pipe(Layer.provide(NodeServices.layer))))
  )
})
