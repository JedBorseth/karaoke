import { Query } from "@effect/ui"
import { Chart, SongId } from "@karaoke/api"
import { Effect, Schema } from "effect"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/** Why a song has no chart: its karaoke track isn't made (or never will be), or the server couldn't say. */
export const SongChartError = Schema.Literals(["NotReady", "Unavailable"])
export type SongChartError = typeof SongChartError.Type

/**
 * A song's melody and word timing, from `GET /karaoke/:videoId/chart`. The
 * server makes it with the song's backing track, so it is there by the time
 * the song is on stage, and stays the same while it is.
 */
export class SongChart extends Query.Service<SongChart>()("karaoke/SongChart", {
  args: { videoId: SongId },
  success: Chart,
  error: SongChartError,
  staleTime: "1 hour"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ videoId }) =>
          api
            .chart(videoId)
            .pipe(
              Effect.mapError((error): SongChartError => (error._tag === "ApiUnavailable" ? "Unavailable" : "NotReady"))
            )
    )
  )
}
