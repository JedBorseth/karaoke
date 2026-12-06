import { Schema } from "effect"

/**
 * How loud a backing track is (EBU R128 integrated loudness and true peak, as
 * ffmpeg's `ebur128` filter measures them) and the gain that plays it at about
 * the same volume as every other track.
 */
export const Loudness = Schema.Struct({
  /** Integrated loudness in LUFS. */
  integratedLufs: Schema.Number,
  /** True peak in dBTP. `null` when the track is silent and so has no peak. */
  truePeakDbtp: Schema.NullOr(Schema.Number),
  /** Decibels to add at playback to bring the track to the target loudness. */
  gainDb: Schema.Number
})
export type Loudness = typeof Loudness.Type
