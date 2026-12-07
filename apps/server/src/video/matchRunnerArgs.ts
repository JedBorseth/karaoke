import { VideoSegment } from "@karaoke/api"
import { Schema } from "effect"

/**
 * What the server hands the match runner (`matchRunner.ts`), as one JSON
 * argument, and what it prints back.
 */
export const MatchRunnerArgs = Schema.Struct({
  ffmpeg: Schema.String,
  /** The song's audio, and the music video's. */
  song: Schema.String,
  video: Schema.String,
  /** Audio past this many seconds is left out. */
  maxSeconds: Schema.Finite.check(Schema.isGreaterThan(0))
})
export type MatchRunnerArgs = typeof MatchRunnerArgs.Type
export const MatchRunnerArgsJson = Schema.fromJsonString(MatchRunnerArgs)

export const MatchResult = Schema.Struct({
  /** The music video's length, in seconds. */
  videoSeconds: Schema.Finite,
  match: Schema.Union([
    Schema.TaggedStruct("Lined", {
      segments: Schema.Array(VideoSegment),
      confidence: Schema.Finite,
      coverage: Schema.Finite
    }),
    Schema.TaggedStruct("Unlined", { reason: Schema.String, coverage: Schema.Finite })
  ])
})
export type MatchResult = typeof MatchResult.Type
export const MatchResultJson = Schema.fromJsonString(MatchResult)
