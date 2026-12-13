import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Option, Schema } from "effect"
import { HandChartVerdict, handChartOf } from "./handChart.ts"
import { errorMessage, RunnerError, report } from "./onnx.ts"
import { HandChartRunnerArgsJson } from "./runnerArgs.ts"
import { pitchTrackOf } from "./track.ts"

/*
 * Lines a hand-made UltraStar chart up with a made track's vocals and judges
 * it (`handChartOf`): writes the song's chart from it, or why it doesn't
 * fit, as JSON to `out`. A second or two of the CPU, so in a process of its
 * own, as the other runners, never in the server's.
 *
 *   node handChartRunner.ts '<HandChartRunnerArgs as JSON>'
 */

const encodeVerdict = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(HandChartVerdict)))

const program = Effect.gen(function* () {
  const args = yield* Schema.decodeUnknownEffect(HandChartRunnerArgsJson)(process.argv[2] ?? "").pipe(
    Effect.mapError(() => new RunnerError({ message: "Usage: node handChartRunner.ts '<HandChartRunnerArgs JSON>'" }))
  )
  const fs = yield* FileSystem.FileSystem
  const track = Option.getOrUndefined(pitchTrackOf(yield* fs.readFileString(args.pitch)))
  if (track === undefined) return yield* new RunnerError({ message: `${args.pitch} is not a pitch track` })
  const verdict = handChartOf(yield* fs.readFileString(args.chart), track)
  const aside = `${args.out}.${process.pid}.tmp`
  yield* fs.writeFileString(aside, encodeVerdict(verdict))
  yield* fs.rename(aside, args.out)
})

program.pipe(
  Effect.tapCause((cause) => report(errorMessage(Cause.squash(cause)))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
