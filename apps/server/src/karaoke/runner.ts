// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Option, Schema } from "effect"
import * as ort from "onnxruntime-node"
import { decodeStereo, encodeAac, resampleMono } from "./ffmpeg.ts"
import { ALIGN_SAMPLE_RATE, LABELS, LETTERS_FILE, lettersOf, lettersText } from "./letters.ts"
import { errorMessage, makeRunModel, openSession, RunnerError, report, swiftF0Of } from "./onnx.ts"
import { type RunnerArgs, RunnerArgsJson } from "./runnerArgs.ts"
import { SAMPLE_RATE, separateVocals } from "./separate.ts"
import { makeStft } from "./stft.ts"
import { type PitchTrack, pitchTrack, pitchTrackText } from "./track.ts"

/*
 * Separates one song's vocals, in a process of its own: the server starts
 * it under `nice`, so the model's memory and minutes of work never touch
 * the server's own process, and are all given back when it ends.
 *
 *   node runner.ts '<RunnerArgs as JSON>'
 *
 * ffmpeg decodes the song; the model takes its vocals out, chunk by chunk,
 * on the GPU when it is given one (falling back to the CPU if the GPU
 * can't); the instrumental is the song minus the vocals. Both are written
 * to the out dir as AAC (`instrumental.m4a`, `vocals.m4a`), with the
 * vocals' pitch track (`pitch.json`: by SwiftF0 when there is a pitch model,
 * else YIN) and, when there is an alignment model, the letters it hears in
 * them (`letters.json`, for lining up the lyrics).
 * It reports on stderr, a line each: `device <cpu|cuda:n>` once the model
 * is loaded, `progress <done> <total>` after each chunk, `unaligned
 * <reason>` when the letters couldn't be worked out (the track is still
 * made, its lyrics timed without them), and `unpitched <reason>` when the
 * pitch model failed and YIN tracked the pitch instead.
 */

const INSTRUMENTAL_BITRATE = "192k"
const VOCALS_BITRATE = "128k"

/** The song as left and right float samples at the model's rate. */
const decode = (args: RunnerArgs) => decodeStereo(args.ffmpeg, args.song, args.maxSeconds, SAMPLE_RATE)

/** Writes stereo samples to `path` as AAC in MP4, ready to play while it loads. */
const encode = (args: RunnerArgs, left: Float32Array, right: Float32Array, bitrate: string, path: string) =>
  encodeAac(args.ffmpeg, left, right, SAMPLE_RATE, bitrate, path)

/** The vocals as 16 kHz mono, as the alignment and pitch models hear them. */
const resample = (args: RunnerArgs, left: Float32Array, right: Float32Array) =>
  resampleMono(args.ffmpeg, left, right, SAMPLE_RATE, ALIGN_SAMPLE_RATE)

/**
 * Writes `letters.json`: the letters the alignment model hears in the
 * vocals (16 kHz mono), on the asked-for device, or the CPU when the GPU can't.
 */
const writeLetters = (args: RunnerArgs, alignModel: string, audio: Float32Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const session = yield* openSession(alignModel, "alignment model", args.device, args.threads)
    const letters = yield* Effect.tryPromise({
      try: () =>
        lettersOf(audio, async (chunk) => {
          const outputs = await session.run({
            audio: new ort.Tensor("float32", Float32Array.from(chunk), [1, chunk.length])
          })
          const output = outputs.logprobs
          if (!(output?.data instanceof Float32Array) || output.dims[2] !== LABELS.length) {
            throw new Error("The alignment model answered no letters")
          }
          return { logProbs: output.data, frames: output.dims[1] ?? 0 }
        }),
      catch: (cause) => new RunnerError({ message: `Hearing the letters failed: ${errorMessage(cause)}` })
    })
    yield* fs.writeFileString(`${args.outDir}/${LETTERS_FILE}`, lettersText(letters))
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const raw = process.argv[2] ?? ""
  const args = yield* Schema.decodeUnknownEffect(RunnerArgsJson)(raw).pipe(
    Effect.mapError(() => new RunnerError({ message: "Usage: node runner.ts '<RunnerArgs JSON>'" }))
  )
  const fs = yield* FileSystem.FileSystem
  const song = yield* decode(args)
  const length = song.left.length
  if (length < SAMPLE_RATE) return yield* new RunnerError({ message: "The song is under a second long" })

  const model = yield* makeRunModel(args.model, args.device, args.threads)
  const vocals = yield* Effect.tryPromise({
    try: () =>
      separateVocals(song, makeStft(), model.runModel, (done, total) => {
        process.stderr.write(`progress ${done} ${total}\n`)
      }),
    catch: (cause) => new RunnerError({ message: `Separating failed: ${errorMessage(cause)}` })
  })
  yield* model.release
  // The vocals as 16 kHz mono, for both models (SwiftF0 reads the alignment model's rate).
  const audio = yield* resample(args, vocals.left, vocals.right).pipe(
    Effect.map(Option.some),
    Effect.catch((error) =>
      Effect.as(report(`unaligned ${error.message.split("\n")[0]?.slice(0, 300) ?? ""}`), Option.none())
    )
  )
  const yin = Effect.sync(() => pitchTrack(vocals.left, vocals.right, SAMPLE_RATE))
  // YIN when SwiftF0 isn't there or fails: never a reason to lose the track.
  const track: PitchTrack =
    args.pitchModel === undefined || Option.isNone(audio)
      ? yield* yin
      : yield* swiftF0Of(args.pitchModel, audio.value, args.threads).pipe(
          Effect.catch((error) =>
            Effect.andThen(report(`unpitched ${error.message.split("\n")[0]?.slice(0, 300) ?? ""}`), yin)
          )
        )
  yield* fs.writeFileString(`${args.outDir}/pitch.json`, pitchTrackText(track))
  if (args.alignModel !== undefined && Option.isSome(audio)) {
    // Without the letters the lyrics are timed as before: never a reason to lose the track.
    yield* writeLetters(args, args.alignModel, audio.value).pipe(
      Effect.catch((error) => report(`unaligned ${error.message.split("\n")[0]?.slice(0, 300) ?? ""}`))
    )
  }

  // The song minus its vocals, written over the song's own buffers.
  for (let i = 0; i < length; i++) {
    song.left[i] = (song.left[i] ?? 0) - (vocals.left[i] ?? 0)
    song.right[i] = (song.right[i] ?? 0) - (vocals.right[i] ?? 0)
  }
  yield* encode(args, song.left, song.right, INSTRUMENTAL_BITRATE, `${args.outDir}/instrumental.m4a`)
  yield* encode(args, vocals.left, vocals.right, VOCALS_BITRATE, `${args.outDir}/vocals.m4a`)
})

program.pipe(
  Effect.tapCause((cause) => report(errorMessage(Cause.squash(cause)))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
