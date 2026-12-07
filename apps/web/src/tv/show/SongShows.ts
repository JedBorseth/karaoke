import type { MusicVideo, Show, SongId } from "@karaoke/api"
import { Context, Effect, Layer } from "effect"
import { KaraokeApi } from "../../services/KaraokeApi.ts"

/**
 * Each song's show (`GET /karaoke/:videoId/show`) and music video
 * (`GET /karaoke/:videoId/video`), for the TV's visuals. Each fails with
 * `NotReady` while the server is still working it out, or `Unavailable`
 * when it can't be reached; the video also with `None` when the song has
 * no music video that fits.
 */
export class SongShows extends Context.Service<
  SongShows,
  {
    readonly show: (videoId: SongId) => Effect.Effect<Show, "NotReady" | "Unavailable">
    readonly musicVideo: (videoId: SongId) => Effect.Effect<MusicVideo, "NotReady" | "None" | "Unavailable">
  }
>()("tv/SongShows") {
  static readonly layer = Layer.effect(SongShows)(
    Effect.gen(function* () {
      const api = yield* KaraokeApi
      return SongShows.of({
        show: (videoId) =>
          api
            .show(videoId)
            .pipe(Effect.mapError((error) => (error._tag === "ShowNotReady" ? ("NotReady" as const) : "Unavailable"))),
        musicVideo: (videoId) =>
          api
            .musicVideo(videoId)
            .pipe(
              Effect.mapError((error) =>
                error._tag === "MusicVideoNotReady"
                  ? ("NotReady" as const)
                  : error._tag === "NoMusicVideo"
                    ? ("None" as const)
                    : ("Unavailable" as const)
              )
            )
      })
    })
  )

  /** No song has a show or a music video: the visuals follow the music live, over the cover. */
  static readonly layerNone = Layer.succeed(SongShows)(
    SongShows.of({ show: () => Effect.fail("NotReady"), musicVideo: () => Effect.fail("None") })
  )
}
