import { Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/*
 * ffmpeg for the runners (`runner.ts`, `../show/runner.ts`): songs decoded
 * to float samples, and samples encoded back to AAC.
 */

export class FfmpegError extends Schema.TaggedError<FfmpegError>()("FfmpegError", { message: Schema.String }) {}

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

/** Runs ffmpeg to the end, answering its output, or failing with the tail of its log. */
export const ffmpegRun = (command: ChildProcess.StandardCommand, what: string) =>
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
      return yield* new FfmpegError({ message: `ffmpeg could not ${what}: ${log.trim().slice(-300)}` })
    }
    return concat(chunks)
  }).pipe(Effect.scoped)

const floats = (bytes: Uint8Array): Float32Array =>
  new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))

/** The first `maxSeconds` of `song` as left and right float samples at `rate`. */
export const decodeStereo = (ffmpeg: string, song: string, maxSeconds: number, rate: number) =>
  Effect.gen(function* () {
    const bytes = yield* ffmpegRun(
      ChildProcess.make(ffmpeg, [
        "-nostdin",
        "-v",
        "error",
        "-t",
        String(maxSeconds),
        "-i",
        song,
        "-f",
        "f32le",
        "-ac",
        "2",
        "-ar",
        String(rate),
        "-"
      ]),
      "decode the song"
    )
    const interleaved = floats(bytes.subarray(0, Math.floor(bytes.byteLength / 8) * 8))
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
export function* interleave(left: Float32Array, right: Float32Array, rate: number): Generator<Uint8Array> {
  for (let start = 0; start < left.length; start += rate) {
    const count = Math.min(rate, left.length - start)
    const block = new Float32Array(2 * count)
    for (let i = 0; i < count; i++) {
      block[2 * i] = left[start + i] ?? 0
      block[2 * i + 1] = right[start + i] ?? 0
    }
    yield new Uint8Array(block.buffer)
  }
}

/** Writes stereo samples at `rate` to `path` as AAC in MP4, ready to play while it loads. */
export const encodeAac = (
  ffmpeg: string,
  left: Float32Array,
  right: Float32Array,
  rate: number,
  bitrate: string,
  path: string
) =>
  ffmpegRun(
    ChildProcess.make(
      ffmpeg,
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
        String(rate),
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
      { stdin: Stream.fromIterable(interleave(left, right, rate)) }
    ),
    `encode ${path}`
  )

/** Stereo samples at `fromRate` as mono at `toRate`, resampled by ffmpeg. */
export const resampleMono = (
  ffmpeg: string,
  left: Float32Array,
  right: Float32Array,
  fromRate: number,
  toRate: number
) =>
  Effect.map(
    ffmpegRun(
      ChildProcess.make(
        ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-f",
          "f32le",
          "-ac",
          "2",
          "-ar",
          String(fromRate),
          "-i",
          "-",
          "-f",
          "f32le",
          "-ac",
          "1",
          "-ar",
          String(toRate),
          "-"
        ],
        { stdin: Stream.fromIterable(interleave(left, right, fromRate)) }
      ),
      "resample"
    ),
    // Copied out, so the samples sit at an aligned offset of their own buffer.
    (bytes) => floats(bytes.slice(0, Math.floor(bytes.byteLength / 4) * 4))
  )
