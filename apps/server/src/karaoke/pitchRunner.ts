import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Schema } from "effect"
import { decodeStereo } from "./ffmpeg.ts"
import { errorMessage, RunnerError, report, swiftF0Of } from "./onnx.ts"
import { PitchRunnerArgsJson } from "./runnerArgs.ts"
import { SWIFT_F0_SAMPLE_RATE } from "./swiftF0.ts"
import { pitchTrackText } from "./track.ts"

/*
 * Tracks a made track's vocals again with the pitch model (SwiftF0), for a
 * track whose `pitch.json` came from YIN: songs separated before SwiftF0
 * are charted from it, without separating them again. In a process of its
 * own, as the other runners, so the server never loads onnxruntime-node. A
 * few seconds a song.
 *
 *   node pitchRunner.ts '<PitchRunnerArgs as JSON>'
 *
 * ffmpeg decodes the kept vocals at 16 kHz; the pitch track is written
 * aside and renamed over `out`, so a reader never sees half of it.
 */

const program = Effect.gen(function* () {
  const args = yield* Schema.decodeUnknownEffect(PitchRunnerArgsJson)(process.argv[2] ?? "").pipe(
    Effect.mapError(() => new RunnerError({ message: "Usage: node pitchRunner.ts '<PitchRunnerArgs JSON>'" }))
  )
  const fs = yield* FileSystem.FileSystem
  const { left, right } = yield* decodeStereo(args.ffmpeg, args.vocals, args.maxSeconds, SWIFT_F0_SAMPLE_RATE)
  const mono = new Float32Array(left.length)
  for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * ((left[i] ?? 0) + (right[i] ?? 0))
  const track = yield* swiftF0Of(args.pitchModel, mono, args.threads)
  const aside = `${args.out}.${process.pid}.tmp`
  yield* fs.writeFileString(aside, pitchTrackText(track))
  yield* fs.rename(aside, args.out)
})

program.pipe(
  Effect.tapCause((cause) => report(errorMessage(Cause.squash(cause)))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
