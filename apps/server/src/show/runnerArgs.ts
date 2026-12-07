import { Schema } from "effect"
import { Device } from "../karaoke/device.ts"

/**
 * What the server hands the show runner (`runner.ts`), as one JSON
 * argument. Its own module, so the server never loads onnxruntime-node.
 */
export const ShowRunnerArgs = Schema.Struct({
  /** HT-Demucs with all four sources (`scripts/export-show-models.sh`). */
  stemsModel: Schema.String,
  /** Beat This! (`scripts/export-show-models.sh`). */
  beatsModel: Schema.String,
  song: Schema.String,
  ffmpeg: Schema.String,
  device: Device,
  threads: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Songs longer than this many seconds are cut here. */
  maxSeconds: Schema.Finite.check(Schema.isGreaterThan(0))
})
export type ShowRunnerArgs = typeof ShowRunnerArgs.Type
export const ShowRunnerArgsJson = Schema.fromJsonString(ShowRunnerArgs)
