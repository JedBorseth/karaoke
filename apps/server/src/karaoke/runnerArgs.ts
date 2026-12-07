import { Schema } from "effect"
import { Device } from "./device.ts"

/**
 * What the server hands the separation runner (`runner.ts`), as one JSON
 * argument. Its own module, so the server never loads onnxruntime-node.
 */
export const RunnerArgs = Schema.Struct({
  model: Schema.String,
  /** The lyrics alignment model, when there is one: the vocals' letters are worked out with it. */
  alignModel: Schema.optional(Schema.String),
  /** The pitch model (SwiftF0), when there is one: the vocals' pitch is tracked with it, else with YIN. */
  pitchModel: Schema.optional(Schema.String),
  song: Schema.String,
  outDir: Schema.String,
  ffmpeg: Schema.String,
  device: Device,
  /** CPU threads for the model. */
  threads: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Songs longer than this many seconds are cut here. */
  maxSeconds: Schema.Finite.check(Schema.isGreaterThan(0))
})
export type RunnerArgs = typeof RunnerArgs.Type
export const RunnerArgsJson = Schema.fromJsonString(RunnerArgs)

/**
 * What the server hands the pitch runner (`pitchRunner.ts`): a made
 * track's vocals, tracked again with the pitch model into `out`.
 */
export const PitchRunnerArgs = Schema.Struct({
  pitchModel: Schema.String,
  vocals: Schema.String,
  out: Schema.String,
  ffmpeg: Schema.String,
  threads: Schema.Int.check(Schema.isGreaterThan(0)),
  maxSeconds: Schema.Finite.check(Schema.isGreaterThan(0))
})
export type PitchRunnerArgs = typeof PitchRunnerArgs.Type
export const PitchRunnerArgsJson = Schema.fromJsonString(PitchRunnerArgs)
