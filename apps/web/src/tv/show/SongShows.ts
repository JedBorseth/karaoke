import type { Show, SongId } from "@karaoke/api"
import { Context, Effect, Layer } from "effect"
import { KaraokeApi } from "../../services/KaraokeApi.ts"

/**
 * Each song's show (`GET /karaoke/:videoId/show`), for the TV's visuals.
 * Fails while the server is still working it out, or can't be reached.
 */
export class SongShows extends Context.Service<
  SongShows,
  { readonly show: (videoId: SongId) => Effect.Effect<Show, "NotReady" | "Unavailable"> }
>()("tv/SongShows") {
  static readonly layer = Layer.effect(SongShows)(
    Effect.gen(function* () {
      const api = yield* KaraokeApi
      return SongShows.of({
        show: (videoId) =>
          api
            .show(videoId)
            .pipe(Effect.mapError((error) => (error._tag === "ShowNotReady" ? ("NotReady" as const) : "Unavailable")))
      })
    })
  )

  /** No song has a show: the visuals follow the music live. */
  static readonly layerNone = Layer.succeed(SongShows)(SongShows.of({ show: () => Effect.fail("NotReady") }))
}
