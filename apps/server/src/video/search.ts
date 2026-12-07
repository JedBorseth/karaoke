import { CatalogUnavailable, type Song } from "@karaoke/api"
import { Array as Arr, Config, Context, Effect, Layer, Option, pipe } from "effect"
import { Innertube, Log, YTNodes } from "youtubei.js"
import { filterSome, songFromListItem } from "../catalog/mapping.ts"
import { swappedVideoOf } from "../catalog/swaps.ts"
import type { VideoCandidate } from "./candidates.ts"

/*
 * Videos that may be a song's music video: YouTube Music's videos for the
 * song's artist and title (official videos first, as it orders them), then
 * the music video the catalog swapped for the song, if it did
 * (`catalog/swaps.ts`).
 */

export class VideoSearch extends Context.Service<
  VideoSearch,
  { readonly candidates: (song: Song) => Effect.Effect<ReadonlyArray<VideoCandidate>, CatalogUnavailable> }
>()("karaoke/VideoSearch") {
  /** No videos for any song: for tests and the in-memory catalog. */
  static readonly layerNone = Layer.succeed(VideoSearch)(VideoSearch.of({ candidates: () => Effect.succeed([]) }))

  /** YouTube Music, signed in as nobody. Connects on the first search, not when the server starts. */
  static readonly layerYouTube = Layer.effect(VideoSearch)(
    Effect.gen(function* () {
      let client: Promise<Innertube> | undefined
      const connect = () => {
        Log.setLevel(Log.Level.ERROR)
        client ??= Innertube.create({ retrieve_player: false, lang: "en" }).catch((error: unknown) => {
          client = undefined
          throw error
        })
        return client
      }
      const search = (query: string) =>
        Effect.tryPromise({
          try: async () => (await connect()).music.search(query, { type: "video" }),
          catch: (cause) => new CatalogUnavailable({ message: cause instanceof Error ? cause.message : String(cause) })
        })
      return VideoSearch.of({
        candidates: (song) =>
          Effect.gen(function* () {
            const artist = song.artists[0]?.name ?? ""
            const result = yield* search(`${artist} ${song.title}`.trim())
            const items = result.contents?.firstOfType(YTNodes.MusicShelf)?.contents ?? []
            const found = filterSome(Arr.fromIterable(items), (item) =>
              pipe(
                songFromListItem(item),
                Option.map(
                  (video): VideoCandidate => ({
                    videoId: video.videoId,
                    title: item.title ?? video.title,
                    artists: video.artists,
                    durationSeconds: video.durationSeconds
                  })
                )
              )
            )
            return withSwapped(song, found)
          })
      })
    })
  )

  /** YouTube, unless the server runs on the in-memory catalog (`KARAOKE_CATALOG=memory`). */
  static readonly layer = Layer.unwrap(
    Effect.map(Config.String("KARAOKE_CATALOG").pipe(Config.withDefault("youtube")), (mode) =>
      mode === "memory" ? VideoSearch.layerNone : VideoSearch.layerYouTube
    )
  )
}

/** The found videos, then the one the catalog swapped for the song (when not found already). */
export const withSwapped = (song: Song, found: ReadonlyArray<VideoCandidate>): ReadonlyArray<VideoCandidate> => {
  const swapped = swappedVideoOf(song.videoId)
  if (swapped === undefined || found.some((video) => video.videoId === swapped.videoId)) return found
  return [
    ...found,
    { videoId: swapped.videoId, title: swapped.title, artists: song.artists, durationSeconds: undefined }
  ]
}
