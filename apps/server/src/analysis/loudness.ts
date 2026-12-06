// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import type { Loudness as LoudnessResult } from "@karaoke/api"
import { Config, Context, Duration, Effect, FileSystem, Layer, Option, Schema, Semaphore, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/*
 * Every backing track should play at about the same volume, as Spotify's
 * Normalize volume does. ffmpeg's `ebur128` filter measures a track's
 * integrated loudness (EBU R128, in LUFS) and its true peak (the highest the
 * waveform reaches between samples, in dBTP). The `Loudness` service measures
 * each file once, cached next to the file; players add the gain, the server
 * only measures.
 */

/** Spotify's and YouTube's level: every track plays at about this loudness. */
export const TARGET_LUFS = -14
/** A track is turned up only as far as keeps its true peak under this. */
export const PEAK_CEILING_DBTP = -1
/** The most a quiet track is turned up, whatever its peaks allow. */
export const MAX_BOOST_DB = 10
/** The most a loud track is turned down. */
export const MAX_CUT_DB = 20
/** Quieter than this is near silence (ebur128 says -70): left alone. */
const SILENT_LUFS = -60

/** What ffmpeg measured. A silent track's true peak is negative infinity. */
export interface Measurement {
  readonly integratedLufs: number
  readonly truePeakDbtp: number
}

const round1 = (value: number): number => Math.round(value * 10) / 10 || 0

const clampGain = (db: number): number => round1(Math.min(MAX_BOOST_DB, Math.max(-MAX_CUT_DB, db)))

/**
 * The gain that brings a measured track to `TARGET_LUFS`. A loud track is
 * turned down all the way; a quiet one is turned up only while its true
 * peak stays under `PEAK_CEILING_DBTP`, so the gain never makes it clip,
 * and never turned down for its peaks alone.
 */
export const gainFor = ({ integratedLufs, truePeakDbtp }: Measurement): number => {
  if (!(integratedLufs > SILENT_LUFS)) return 0
  const wanted = TARGET_LUFS - integratedLufs
  if (wanted <= 0) return clampGain(wanted)
  const headroom = Number.isFinite(truePeakDbtp) ? Math.max(0, PEAK_CEILING_DBTP - truePeakDbtp) : wanted
  return clampGain(Math.min(wanted, headroom))
}

/** A measurement as the API reports it: with its gain, and `null` for a missing peak. */
export const toLoudness = (measurement: Measurement): LoudnessResult => ({
  integratedLufs: measurement.integratedLufs,
  truePeakDbtp: Number.isFinite(measurement.truePeakDbtp) ? measurement.truePeakDbtp : null,
  gainDb: gainFor(measurement)
})

// FFMPEG

/**
 * The `ebur128` filter: with true peak, and with its per-frame lines lowered
 * to verbose, so at ffmpeg's `info` level it logs only its summary.
 */
export const EBUR128_FILTER = "ebur128=peak=true:framelog=verbose"

const NUMBER = String.raw`(-?(?:\d+(?:\.\d+)?|inf))`
const INTEGRATED = new RegExp(String.raw`^\s*I:\s+${NUMBER} LUFS`, "m")
const TRUE_PEAK = new RegExp(String.raw`True peak:\s*\n\s*Peak:\s+${NUMBER} dBFS`, "m")

const toNumber = (text: string): number => (text === "inf" ? Infinity : text === "-inf" ? -Infinity : Number(text))

/**
 * The loudness in ffmpeg's log (its stderr) from `EBUR128_FILTER`, read
 * from the filter's summary. A silent track's peak is `-inf`, kept as such.
 */
export const parseEbur128Summary = (log: string): Option.Option<Measurement> => {
  const summaryAt = log.lastIndexOf("Summary:")
  if (summaryAt === -1) return Option.none()
  const summary = log.slice(summaryAt)
  const integrated = INTEGRATED.exec(summary)?.[1]
  const peak = TRUE_PEAK.exec(summary)?.[1]
  if (integrated === undefined || peak === undefined) return Option.none()
  const integratedLufs = toNumber(integrated)
  const truePeakDbtp = toNumber(peak)
  return Number.isFinite(integratedLufs) && !Number.isNaN(truePeakDbtp)
    ? Option.some({ integratedLufs, truePeakDbtp })
    : Option.none()
}

// SERVICE

/** The suffix of the JSON file that keeps a file's measurement, after its name. */
export const CACHE_SUFFIX = ".loudness.json"

const MEASURE_CONCURRENCY = 2
const MEASURE_TIMEOUT = Duration.minutes(2)

/** A measurement as it is kept in the cache file: a missing peak is `null`, as JSON has no infinity. */
const CachedMeasurement = Schema.Struct({
  integratedLufs: Schema.Number,
  truePeakDbtp: Schema.NullOr(Schema.Number)
})
const decodeCache = Schema.decodeUnknownEffect(Schema.fromJsonString(CachedMeasurement))

/** ffmpeg's options for a file: no stdin, banner or progress, and the `info` log level its summary is written at. */
const ffmpegArgs = (file: string): ReadonlyArray<string> => [
  "-nostdin",
  "-hide_banner",
  "-nostats",
  "-v",
  "info",
  "-i",
  file,
  "-map",
  "0:a:0",
  "-af",
  EBUR128_FILTER,
  "-f",
  "null",
  "-"
]

export class LoudnessError extends Schema.TaggedError<LoudnessError>()("LoudnessError", {
  message: Schema.String
}) {}

const makeLoudness = (ffmpeg: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const semaphore = yield* Semaphore.make(MEASURE_CONCURRENCY)

    const runFfmpeg = (file: string): Effect.Effect<string, LoudnessError> =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(ffmpeg, ffmpegArgs(file)))
        const [, log, exitCode] = yield* Effect.all(
          [Stream.runDrain(handle.stdout), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
          { concurrency: "unbounded" }
        )
        if (exitCode !== 0) {
          return yield* new LoudnessError({ message: `ffmpeg exited ${exitCode}: ${log.trim().slice(-300)}` })
        }
        return log
      }).pipe(
        Effect.scoped,
        semaphore.withPermits(1),
        Effect.timeoutOrElse({
          duration: MEASURE_TIMEOUT,
          orElse: () => Effect.fail(new LoudnessError({ message: "ffmpeg took too long to measure loudness" }))
        }),
        Effect.catchTag("PlatformError", (error) =>
          Effect.fail(
            new LoudnessError({
              message:
                error.reason._tag === "NotFound"
                  ? `ffmpeg is not installed (tried "${ffmpeg}"); set FFMPEG_PATH`
                  : `Running ffmpeg failed: ${error.message}`
            })
          )
        )
      )

    const readCache = (file: string): Effect.Effect<Option.Option<Measurement>> =>
      fs.readFileString(file + CACHE_SUFFIX).pipe(
        Effect.flatMap(decodeCache),
        Effect.map(
          ({ integratedLufs, truePeakDbtp }): Measurement => ({
            integratedLufs,
            truePeakDbtp: truePeakDbtp ?? Number.NEGATIVE_INFINITY
          })
        ),
        Effect.option
      )

    const writeCache = (file: string, loudness: LoudnessResult): Effect.Effect<void> => {
      const cachePath = file + CACHE_SUFFIX
      const temporary = `${cachePath}.part`
      // A cache that cannot be written is not worth failing a measurement over.
      return fs
        .writeFileString(temporary, JSON.stringify(loudness))
        .pipe(Effect.andThen(fs.rename(temporary, cachePath)), Effect.ignore)
    }

    const measureOnce = (file: string): Effect.Effect<LoudnessResult, LoudnessError> =>
      Effect.gen(function* () {
        const log = yield* runFfmpeg(file)
        const measurement = yield* Option.match(parseEbur128Summary(log), {
          onNone: () => Effect.fail(new LoudnessError({ message: "ffmpeg measured no loudness" })),
          onSome: Effect.succeed
        })
        const result = toLoudness(measurement)
        yield* writeCache(file, result)
        return result
      })

    return Loudness.of({
      measure: (file) =>
        readCache(file).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => measureOnce(file),
              onSome: (measurement) => Effect.succeed(toLoudness(measurement))
            })
          ),
          Effect.withSpan("Loudness.measure", { attributes: { file } })
        )
    })
  })

export class Loudness extends Context.Service<
  Loudness,
  {
    /**
     * The loudness of the audio file at `file`, measured with ffmpeg the
     * first time and read from `<file>.loudness.json` after that.
     */
    readonly measure: (file: string) => Effect.Effect<LoudnessResult, LoudnessError>
  }
>()("karaoke/Loudness") {
  /** Measures every file with the ffmpeg program at `ffmpeg`. */
  static readonly makeLayer = (ffmpeg: string) => Layer.effect(Loudness, makeLoudness(ffmpeg))

  /** Measures with the ffmpeg named by `FFMPEG_PATH` (`ffmpeg` on the PATH by default). */
  static readonly layer = Layer.effect(
    Loudness,
    Effect.gen(function* () {
      const ffmpeg = yield* Config.String("FFMPEG_PATH").pipe(Config.withDefault("ffmpeg"))
      return yield* makeLoudness(ffmpeg)
    })
  )
}
