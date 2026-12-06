import { Query } from "@effect/ui"
import { Lyrics, SongId } from "@karaoke/api"
import { Effect, Schema } from "effect"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/** Why a song has no lyrics to show: none are timed for it, or the server couldn't say. */
export const SongLyricsError = Schema.Literals(["NotFound", "Unavailable"])
export type SongLyricsError = typeof SongLyricsError.Type

/** A catalog song's timed lyrics, from `GET /lyrics/:videoId`. They never change, so they're kept a while. */
export class SongLyrics extends Query.Service<SongLyrics>()("karaoke/SongLyrics", {
  args: { videoId: SongId },
  success: Lyrics,
  error: SongLyricsError,
  staleTime: "1 hour"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ videoId }) =>
          api
            .lyrics(videoId)
            .pipe(
              Effect.mapError(
                (error): SongLyricsError => (error._tag === "ApiUnavailable" ? "Unavailable" : "NotFound")
              )
            )
    )
  )
}
