// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Effect, Schema } from "effect"
import * as ort from "onnxruntime-node"
import { type Device, deviceLabel } from "./device.ts"
import { LABELS, lettersOf } from "./letters.ts"
import type { RunModel } from "./separate.ts"
import { BINS } from "./stft.ts"
import { type RunSwiftF0, SWIFT_F0_MAX_HZ, SWIFT_F0_MIN_HZ, swiftF0Track } from "./swiftF0.ts"

/*
 * ONNX Runtime for the runners (`runner.ts`, `../show/runner.ts`), which
 * run in processes of their own: never import this from the server.
 */

export class RunnerError extends Schema.TaggedError<RunnerError>()("RunnerError", { message: Schema.String }) {}

/** One line on stderr, where the server reads a runner's progress. */
export const report = (line: string) => Effect.sync(() => process.stderr.write(`${line}\n`))

export const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

export const sessionOptions = (device: Device, threads: number): ort.InferenceSession.SessionOptions => ({
  executionProviders: device._tag === "Cuda" ? [{ name: "cuda", deviceId: device.deviceId }] : ["cpu"],
  intraOpNumThreads: threads,
  interOpNumThreads: 1,
  // Without the arena and memory patterns a CPU run peaks about a
  // gigabyte lower, at no measurable cost in speed.
  enableCpuMemArena: false,
  enableMemPattern: false,
  graphOptimizationLevel: "all"
})

/**
 * A session for the model at `path` on `device`, or on the CPU when the GPU
 * can't load it; released with the scope.
 */
export const openSession = (path: string, what: string, device: Device, threads: number) => {
  const open = (on: Device) =>
    Effect.tryPromise({
      try: () => ort.InferenceSession.create(path, sessionOptions(on, threads)),
      catch: (cause) =>
        new RunnerError({ message: `Loading the ${what} on ${deviceLabel(on)}: ${errorMessage(cause)}` })
    })
  return Effect.acquireRelease(
    open(device).pipe(Effect.catch((error) => (device._tag === "Cpu" ? Effect.fail(error) : open({ _tag: "Cpu" })))),
    (session) => Effect.promise(() => session.release().catch(() => undefined))
  )
}

/**
 * An HT-Demucs export (`mix` and `mag` in, `spec` and `wave` out) on the
 * asked-for device. A GPU that fails, loading the model or running a chunk,
 * is swapped for the CPU once, and the chunk run again. Reports `device
 * <label>` once loaded, and `fallback <reason>` when it falls back.
 */
export const makeRunModel = (modelPath: string, asked: Device, threads: number) =>
  Effect.gen(function* () {
    const open = (device: Device) =>
      Effect.tryPromise({
        try: () => ort.InferenceSession.create(modelPath, sessionOptions(device, threads)),
        catch: (cause) =>
          new RunnerError({ message: `Loading the model on ${deviceLabel(device)}: ${errorMessage(cause)}` })
      })
    const cpu: Device = { _tag: "Cpu" }
    const fallBack = (reason: string) =>
      Effect.andThen(report(`fallback ${reason.split("\n")[0]?.slice(0, 300) ?? ""}`), open(cpu))

    let device = asked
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
            throw new Error("The model answered nothing")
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

/**
 * SwiftF0 (`swiftF0.ts`) on the CPU: it is small, and a GPU would spend
 * longer loading it than running it. Released with the scope.
 */
export const openSwiftF0 = (path: string, threads: number) =>
  Effect.map(
    openSession(path, "pitch model", { _tag: "Cpu" }, threads),
    (session): RunSwiftF0 =>
      async (audio) => {
        const outputs = await session.run({
          audio: new ort.Tensor("float32", Float32Array.from(audio), [1, audio.length]),
          fmin: new ort.Tensor("float32", Float32Array.of(SWIFT_F0_MIN_HZ), []),
          fmax: new ort.Tensor("float32", Float32Array.of(SWIFT_F0_MAX_HZ), [])
        })
        const pitch = outputs.pitch?.data
        const confidence = outputs.confidence?.data
        if (
          !(pitch instanceof Float64Array || pitch instanceof Float32Array) ||
          !(confidence instanceof Float32Array)
        ) {
          throw new Error("The pitch model answered no pitch")
        }
        return { pitch, confidence }
      }
  )

/** The vocals' pitch by SwiftF0, from the vocals as 16 kHz mono. */
export const swiftF0Of = (pitchModel: string, audio: Float32Array, threads: number) =>
  Effect.gen(function* () {
    const run = yield* openSwiftF0(pitchModel, threads)
    return yield* Effect.tryPromise({
      try: () => swiftF0Track(audio, run),
      catch: (cause) => new RunnerError({ message: `Tracking the pitch failed: ${errorMessage(cause)}` })
    })
  }).pipe(Effect.scoped)

/**
 * The letters the alignment model hears in the vocals (16 kHz mono), on the
 * asked-for device, or the CPU when the GPU can't.
 */
export const hearLetters = (alignModel: string, audio: Float32Array, device: Device, threads: number) =>
  Effect.gen(function* () {
    const session = yield* openSession(alignModel, "alignment model", device, threads)
    return yield* Effect.tryPromise({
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
  }).pipe(Effect.scoped)
