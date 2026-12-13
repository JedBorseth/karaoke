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
  /** Which alignment model that is (`model.ts`), recorded in `letters.json`. */
  alignModelName: Schema.optional(Schema.String),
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
 * What the server hands the listen runner (`listenRunner.ts`): a made
 * track's kept vocals, heard again by the pitch model into `pitch`, and/or
 * by the alignment model into `letters`.
 */
export const ListenRunnerArgs = Schema.Struct({
  vocals: Schema.String,
  pitch: Schema.optional(Schema.Struct({ model: Schema.String, out: Schema.String })),
  letters: Schema.optional(Schema.Struct({ model: Schema.String, name: Schema.String, out: Schema.String })),
  ffmpeg: Schema.String,
  device: Device,
  threads: Schema.Int.check(Schema.isGreaterThan(0)),
  maxSeconds: Schema.Finite.check(Schema.isGreaterThan(0))
})
export type ListenRunnerArgs = typeof ListenRunnerArgs.Type
export const ListenRunnerArgsJson = Schema.fromJsonString(ListenRunnerArgs)

/**
 * What the server hands the note runner (`noteRunner.ts`): a made track's
 * pitch track and, when it has them, its letters, heard by the note model
 * into `out` (`notes.json`).
 */
export const NoteRunnerArgs = Schema.Struct({
  model: Schema.String,
  pitch: Schema.String,
  letters: Schema.optional(Schema.String),
  out: Schema.String,
  threads: Schema.Int.check(Schema.isGreaterThan(0))
})
export type NoteRunnerArgs = typeof NoteRunnerArgs.Type
export const NoteRunnerArgsJson = Schema.fromJsonString(NoteRunnerArgs)

/**
 * What the server hands the hand-chart runner (`handChartRunner.ts`): a made
 * track's pitch track and a hand-made UltraStar chart, lined up and judged
 * into `out`.
 */
export const HandChartRunnerArgs = Schema.Struct({
  pitch: Schema.String,
  chart: Schema.String,
  out: Schema.String
})
export type HandChartRunnerArgs = typeof HandChartRunnerArgs.Type
export const HandChartRunnerArgsJson = Schema.fromJsonString(HandChartRunnerArgs)
