import { Query } from "@effect/ui"
import { HighScores as HighScoresSchema } from "@karaoke/api"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/**
 * The score book's high scores, live from the server's `GET /scores/events`
 * stream: every component that watches it shares one connection, and each
 * event replaces the whole list.
 */
export class HighScores extends Query.StreamService<HighScores>()("karaoke/HighScores", {
  success: HighScoresSchema,
  idleTimeToLive: "10 seconds"
}) {
  static readonly layer = this.toLayer(KaraokeApi.useSync((api) => () => api.scoreChanges))
}
