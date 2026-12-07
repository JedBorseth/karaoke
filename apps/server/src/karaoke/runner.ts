// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as ort from "onnxruntime-node"
import { type Device, deviceLabel } from "./device.ts"
import { ALIGN_SAMPLE_RATE, LABELS, LETTERS_FILE, lettersOf, lettersText } from "./letters.ts"
import { type RunnerArgs, RunnerArgsJson } from "./runnerArgs.ts"
import { type RunModel, SAMPLE_RATE, separateVocals } from "./separate.ts"
import { BINS, makeStft } from "./stft.ts"
import { pitchTrack, pitchTrackText } from "./track.ts"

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
 * vocals' pitch track (`pitch.json`) and, when there is an alignment model,
 * the letters it hears in them (`letters.json`, for lining up the lyrics).
 * It reports on stderr, a line each: `device <cpu|cuda:n>` once the model
 * is loaded, `progress <done> <total>` after each chunk, and `unaligned
 * <reason>` when the letters couldn't be worked out (the track is still
 * made, its lyrics timed without them).
 */

const INSTRUMENTAL_BITRATE = "192k"
const VOCALS_BITRATE = "128k"

class RunnerError extends Schema.TaggedError<RunnerError>()("RunnerError", { message: Schema.String }) {}

const report = (line: string) => Effect.sync(() => process.stderr.write(`${line}\n`))

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

/** Runs ffmpeg to the end, failing with the tail of its log. */
const ffmpegRun = (command: ChildProcess.StandardCommand, what: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    // In the runner's own process group, so the server stopping the runner stops its ffmpeg with it.
    const handle = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, { ...command.options, detached: false })
    )
    const [chunks, log, exitCode] = yield* Effect.all(
      [Stream.runCollect(handle.stdout), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: "unbounded" }
    )
    if (exitCode !== 0) {
      return yield* new RunnerError({ message: `ffmpeg could not ${what}: ${log.trim().slice(-300)}` })
    }
    return concat(chunks)
  }).pipe(Effect.scoped)

/** The song as left and right float samples at the model's rate. */
const decode = (args: RunnerArgs) =>
  Effect.gen(function* () {
    const bytes = yield* ffmpegRun(
      ChildProcess.make(args.ffmpeg, [
        "-nostdin",
        "-v",
        "error",
        "-t",
        String(args.maxSeconds),
        "-i",
        args.song,
        "-f",
        "f32le",
        "-ac",
        "2",
        "-ar",
        String(SAMPLE_RATE),
        "-"
      ]),
      "decode the song"
    )
    const interleaved = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 8) * 2)
    const length = interleaved.length / 2
    const left = new Float32Array(length)
    const right = new Float32Array(length)
    for (let i = 0; i < length; i++) {
      left[i] = interleaved[2 * i] ?? 0
      right[i] = interleaved[2 * i + 1] ?? 0
    }
    return { left, right }
  })

/** Stereo samples, interleaved a second at a time, as raw bytes for ffmpeg. */
function* interleave(left: Float32Array, right: Float32Array): Generator<Uint8Array> {
  for (let start = 0; start < left.length; start += SAMPLE_RATE) {
    const count = Math.min(SAMPLE_RATE, left.length - start)
    const block = new Float32Array(2 * count)
    for (let i = 0; i < count; i++) {
      block[2 * i] = left[start + i] ?? 0
      block[2 * i + 1] = right[start + i] ?? 0
    }
    yield new Uint8Array(block.buffer)
  }
}

/** Writes stereo samples to `path` as AAC in MP4, ready to play while it loads. */
const encode = (args: RunnerArgs, left: Float32Array, right: Float32Array, bitrate: string, path: string) =>
  ffmpegRun(
    ChildProcess.make(
      args.ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-f",
        "f32le",
        "-ac",
        "2",
        "-ar",
        String(SAMPLE_RATE),
        "-i",
        "-",
        "-c:a",
        "aac",
        "-b:a",
        bitrate,
        "-movflags",
        "+faststart",
        path
      ],
      { stdin: Stream.fromIterable(interleave(left, right)) }
    ),
    `encode ${path}`
  )

const sessionOptions = (args: RunnerArgs, device: Device): ort.InferenceSession.SessionOptions => ({
  executionProviders: device._tag === "Cuda" ? [{ name: "cuda", deviceId: device.deviceId }] : ["cpu"],
  intraOpNumThreads: args.threads,
  interOpNumThreads: 1,
  // Without the arena and memory patterns a CPU run peaks about a
  // gigabyte lower, at no measurable cost in speed.
  enableCpuMemArena: false,
  enableMemPattern: false,
  graphOptimizationLevel: "all"
})

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * The model, on the asked-for device. A GPU that fails, loading the model
 * or running a chunk, is swapped for the CPU once, and the chunk run again.
 */
const makeRunModel = (args: RunnerArgs) =>
  Effect.gen(function* () {
    const open = (device: Device) =>
      Effect.tryPromise({
        try: () => ort.InferenceSession.create(args.model, sessionOptions(args, device)),
        catch: (cause) =>
          new RunnerError({ message: `Loading the model on ${deviceLabel(device)}: ${errorMessage(cause)}` })
      })
    const cpu: Device = { _tag: "Cpu" }
    const fallBack = (reason: string) =>
      Effect.andThen(report(`fallback ${reason.split("\n")[0]?.slice(0, 300) ?? ""}`), open(cpu))

    let device = args.device
    let session = yield* open(device).pipe(
      Effect.catch((error) =>
        device._tag === "Cpu"
          ? Effect.fail(error)
          : Effect.tap(
              fallBack(error.message),
              Effect.sync(() => {
                device = cpu
              })
            )
      )
    )
    yield* report(`device ${deviceLabel(device)}`)

    const runOnce = (wave: Float32Array, spectrogram: Float32Array, frames: number) =>
      session
        .run({
          mix: new ort.Tensor("float32", wave, [1, 2, wave.length / 2]),
          mag: new ort.Tensor("float32", spectrogram, [1, 4, BINS, frames])
        })
        .then((outputs) => {
          const spec = outputs.spec?.data
          const time = outputs.wave?.data
          if (!(spec instanceof Float32Array) || !(time instanceof Float32Array)) {
            throw new Error("The model answered no vocals")
          }
          return { spectrogram: spec, wave: time }
        })

    const runModel: RunModel = async (wave, spectrogram, frames) => {
      try {
        return await runOnce(wave, spectrogram, frames)
      } catch (cause) {
        if (device._tag === "Cpu") throw cause
        const failed = session
        device = { _tag: "Cpu" }
        session = await Effect.runPromise(fallBack(`running on the GPU failed: ${errorMessage(cause)}`))
        await failed.release().catch(() => undefined)
        await Effect.runPromise(report(`device ${deviceLabel(device)}`))
        return await runOnce(wave, spectrogram, frames)
      }
    }
    return {
      runModel,
      device: () => device,
      release: Effect.promise(() => session.release().catch(() => undefined))
    }
  })

/** The vocals as 16 kHz mono, as the alignment model hears them. */
const resample = (args: RunnerArgs, left: Float32Array, right: Float32Array) =>
  Effect.map(
    ffmpegRun(
      ChildProcess.make(
        args.ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-f",
          "f32le",
          "-ac",
          "2",
          "-ar",
          String(SAMPLE_RATE),
          "-i",
          "-",
          "-f",
          "f32le",
          "-ac",
          "1",
          "-ar",
          String(ALIGN_SAMPLE_RATE),
          "-"
        ],
        { stdin: Stream.fromIterable(interleave(left, right)) }
      ),
      "resample the vocals"
    ),
    (bytes) => new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))
  )

/**
 * Writes `letters.json`: the letters the alignment model hears in the
 * vocals, on the asked-for device, or the CPU when the GPU can't.
 */
const writeLetters = (args: RunnerArgs, alignModel: string, left: Float32Array, right: Float32Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const audio = yield* resample(args, left, right)
    const open = (device: Device) =>
      Effect.tryPromise({
        try: () => ort.InferenceSession.create(alignModel, sessionOptions(args, device)),
        catch: (cause) =>
          new RunnerError({ message: `Loading the alignment model on ${deviceLabel(device)}: ${errorMessage(cause)}` })
      })
    const session = yield* Effect.acquireRelease(
      open(args.device).pipe(
        Effect.catch((error) => (args.device._tag === "Cpu" ? Effect.fail(error) : open({ _tag: "Cpu" })))
      ),
      (session) => Effect.promise(() => session.release().catch(() => undefined))
    )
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

  const model = yield* makeRunModel(args)
  const vocals = yield* Effect.tryPromise({
    try: () =>
      separateVocals(song, makeStft(), model.runModel, (done, total) => {
        process.stderr.write(`progress ${done} ${total}\n`)
      }),
    catch: (cause) => new RunnerError({ message: `Separating failed: ${errorMessage(cause)}` })
  })
  yield* model.release
  yield* fs.writeFileString(
    `${args.outDir}/pitch.json`,
    pitchTrackText(pitchTrack(vocals.left, vocals.right, SAMPLE_RATE))
  )
  if (args.alignModel !== undefined) {
    // Without the letters the lyrics are timed as before: never a reason to lose the track.
    yield* writeLetters(args, args.alignModel, vocals.left, vocals.right).pipe(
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
