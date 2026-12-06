import { Query } from "@effect/ui"
import { QueueEntry } from "@karaoke/api"
import { Schema } from "effect"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/**
 * The singer queue, live from the server's `GET /queue/events` stream. Every
 * component that watches it shares one connection, and each event replaces
 * the whole queue.
 */
export class LiveQueue extends Query.StreamService<LiveQueue>()("karaoke/LiveQueue", {
  success: Schema.Array(QueueEntry),
  idleTimeToLive: "10 seconds"
}) {
  static readonly layer = this.toLayer(KaraokeApi.useSync((api) => () => api.queueChanges))
}
