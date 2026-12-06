import { Query } from "@effect/ui"
import { QueueState } from "@karaoke/api"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/**
 * The singer queue and the session (who's on stage), live from the server's
 * `GET /queue/events` stream. Every component that watches it shares one
 * connection, and each event replaces the whole state.
 */
export class LiveQueue extends Query.StreamService<LiveQueue>()("karaoke/LiveQueue", {
  success: QueueState,
  idleTimeToLive: "10 seconds"
}) {
  static readonly layer = this.toLayer(KaraokeApi.useSync((api) => () => api.queueChanges))
}
