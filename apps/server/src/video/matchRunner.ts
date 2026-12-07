import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { ffmpegRun } from "../karaoke/ffmpeg.ts"
import { ALIGN_SAMPLE_RATE, alignFeatures, matchFeatures } from "./align.ts"
import { MatchResultJson, MatchRunnerArgsJson } from "./matchRunnerArgs.ts"

/*
 * Lines up a music video's sound with its song's (`align.ts`), in a process
 * of its own so the server's event loop never waits on the FFTs:
 *
 *   node matchRunner.ts '<MatchRunnerArgs as JSON>'
 *
 * ffmpeg decodes both to mono at `ALIGN_SAMPLE_RATE`; the result is printed
 * on stdout as JSON (`MatchResult`), an error as the last line of stderr.
 */

class MatchRunnerError extends Schema.TaggedError<MatchRunnerError>()("MatchRunnerError", {
  message: Schema.String
}) {}

const decodeMono = (ffmpeg: string, file: string, maxSeconds: number) =>
  Effect.map(
    ffmpegRun(
      ChildProcess.make(ffmpeg, [
        "-nostdin",
        "-v",
        "error",
        "-t",
        String(maxSeconds),
        "-i",
        file,
        "-vn",
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        String(ALIGN_SAMPLE_RATE),
        "-"
      ]),
      `decode ${file}`
    ),
    (bytes) => new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4)).slice()
  )

const program = Effect.gen(function* () {
  const args = yield* Schema.decodeUnknownEffect(MatchRunnerArgsJson)(process.argv[2] ?? "").pipe(
    Effect.mapError(() => new MatchRunnerError({ message: "Usage: node matchRunner.ts '<MatchRunnerArgs JSON>'" }))
  )
  const song = yield* decodeMono(args.ffmpeg, args.song, args.maxSeconds)
  const video = yield* decodeMono(args.ffmpeg, args.video, args.maxSeconds)
  const match = matchFeatures(alignFeatures(song), alignFeatures(video))
  const text = Schema.encodeSync(MatchResultJson)({ videoSeconds: video.length / ALIGN_SAMPLE_RATE, match })
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => process.stdout.write(text, (error) => (error ? reject(error) : resolve())))
  )
})

program.pipe(
  Effect.tapCause((cause) =>
    Effect.sync(() => {
      const error = Cause.squash(cause)
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    })
  ),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
