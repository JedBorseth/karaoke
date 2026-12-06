import { Query } from "@effect/ui"
import { Song } from "@karaoke/api"
import { Effect, Schema } from "effect"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/** Songs whose title or artist matches `search`; every song when it's empty. */
export class SearchSongs extends Query.Service<SearchSongs>()("karaoke/SearchSongs", {
  args: { search: Schema.String },
  success: Schema.Array(Song),
  error: Schema.String,
  staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ search }) =>
          api.searchSongs(search).pipe(Effect.mapError((e) => e.message))
    )
  )
}
