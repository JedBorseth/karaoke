import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { QueueEntryId } from "./Queue.ts"
import { Take } from "./Session.ts"
import { Song, SongId } from "./Song.ts"

/*
 * The score book: how every song sung to its end was scored. The TV scores
 * each mic live against the song's melody chart and, once the song is over
 * (the stage's `Results`), sends the take's scores; the server keeps them
 * with the singer and the song, and everyone sees the high scores.
 */

/** A score out of 10 000 for a whole song. */
export const Score = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }))

/** Which of the TV's two mics: 1 or 2. A duet scores both against the same melody. */
export const MicSlot = Schema.Literals([1, 2])
export type MicSlot = typeof MicSlot.Type

/** How a whole song was sung, in a word, from its score. */
export const ScoreWord = Schema.Literals(["Superstar", "Rock star", "Natural", "Getting there", "Brave effort"])
export type ScoreWord = typeof ScoreWord.Type

/** The word for a score: the same thresholds as the TV's scorer (`@karaoke/dsp`). */
export const scoreWord = (score: number): ScoreWord => {
  if (score >= 9000) return "Superstar"
  if (score >= 7500) return "Rock star"
  if (score >= 6000) return "Natural"
  if (score >= 4000) return "Getting there"
  return "Brave effort"
}

/** One mic's part of a take. */
export const PartScore = Schema.Struct({
  mic: MicSlot,
  score: Score,
  /** Lines sung almost all on pitch, of the song's `lines`. */
  perfectLines: Schema.Natural,
  lines: Schema.Natural
})
export type PartScore = typeof PartScore.Type

const eachMicOnce = Schema.makeFilter<ReadonlyArray<PartScore>>(
  (parts) => new Set(parts.map((part) => part.mic)).size === parts.length || "each mic may be scored only once",
  { title: "each mic once" }
)

/**
 * What the TV sends when a take is over: the mics that sang. The entry and
 * take must be the ones in the stage's `Results` now.
 */
export const TakeScores = Schema.Struct({
  entryId: QueueEntryId,
  take: Take,
  parts: Schema.Array(PartScore).check(Schema.isMinLength(1), Schema.isMaxLength(2), eachMicOnce)
})
export type TakeScores = typeof TakeScores.Type

/** A take in the score book. Its `score` is its best part's. */
export class TakeScore extends Schema.Class<TakeScore>("TakeScore")({
  entryId: QueueEntryId,
  take: Take,
  singer: Schema.String,
  song: Song,
  score: Score,
  word: ScoreWord,
  parts: Schema.Array(PartScore),
  sungAt: Schema.DateTimeUtc
}) {}

/** The answer to recording a take. */
export class RecordedTake extends Schema.Class<RecordedTake>("RecordedTake")({
  take: TakeScore,
  /** The singer's best score for the song before this take, if they had sung it. */
  previousBest: Schema.NullOr(Score),
  /** The song's best takes, best first, this one included if it made it. */
  songTop: Schema.Array(TakeScore)
}) {}

/** The high scores: the best takes, and the latest ones. */
export class HighScores extends Schema.Class<HighScores>("HighScores")({
  /** Best first. */
  top: Schema.Array(TakeScore),
  /** Latest first. */
  recent: Schema.Array(TakeScore)
}) {}

/** A take can only be scored while its results show (the stage's `Results` for that entry and take). */
export class TakeNotFinished extends Schema.TaggedError<TakeNotFinished>()(
  "TakeNotFinished",
  { entryId: QueueEntryId, take: Take },
  { httpApiStatus: 409 }
) {}

export class ScoresApi extends HttpApiGroup.make("scores")
  .add(
    // Sending a take again answers what was kept the first time.
    HttpApiEndpoint.post("record", "/", {
      payload: TakeScores,
      success: RecordedTake,
      error: TakeNotFinished
    }),
    HttpApiEndpoint.get("list", "/", {
      query: { videoId: Schema.optional(SongId) },
      success: HighScores
    }).annotate(OpenApi.Description, "The high scores, or one song's with `videoId`."),
    // Server-sent events: the high scores on connect, then after every take kept.
    HttpApiEndpoint.get("events", "/events", {
      success: HttpApiSchema.StreamSse({ data: HighScores, keepAlive: "20 seconds" })
    })
  )
  .prefix("/scores")
  .annotateMerge(OpenApi.annotations({ title: "Scores", description: "The score book: every song sung to its end" })) {}
