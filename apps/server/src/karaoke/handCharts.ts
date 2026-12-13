import { SongId } from "@karaoke/api"
import { Config, Context, Effect, Exit, flow, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Catalog } from "../catalog/index.ts"
import { USER_AGENT } from "../lyrics/lrclib.ts"
import { type HandChartEntry, handChartCandidates, handChartIndexOf } from "./handChart.ts"

/*
 * allkaraoke's hand-made UltraStar charts, over the network: its index,
 * fetched when a song is first charted and kept a day, and the charts that
 * may be a song (`handChartCandidates`). `HAND_CHARTS_URL` points at
 * another copy of its `public/songs/`; empty turns hand-made charts off.
 * The charts carry their songs' lyrics and no licence, so they are only
 * ever fetched, never kept in the repository.
 */

export const DEFAULT_HAND_CHARTS_URL = "https://raw.githubusercontent.com/Asvarox/allkaraoke/HEAD/public/songs/"

/** A hand-made chart that may be the song: its index entry and its UltraStar text. */
export interface HandChartFile {
  readonly entry: HandChartEntry
  readonly text: string
}

export class HandCharts extends Context.Service<
  HandCharts,
  {
    /**
     * The hand-made charts that may be the song, best first; none when it
     * has none. Failing means they couldn't be looked up just now.
     */
    readonly candidates: (videoId: string) => Effect.Effect<ReadonlyArray<HandChartFile>, string>
  }
>()("karaoke/HandCharts") {
  /** allkaraoke's charts, or the copy at `HAND_CHARTS_URL`, for the catalog's songs. Needs `Catalog` and an `HttpClient`. */
  static readonly layer = Layer.effect(HandCharts)(
    Effect.gen(function* () {
      const baseUrl = yield* Config.String("HAND_CHARTS_URL").pipe(Config.withDefault(DEFAULT_HAND_CHARTS_URL))
      if (baseUrl.trim() === "") return HandCharts.of({ candidates: () => Effect.succeed([]) })
      const catalog = yield* Catalog
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(flow(HttpClientRequest.setHeader("user-agent", USER_AGENT)))
      )
      const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
      const isSongId = Schema.is(SongId)

      const get = (url: string) =>
        client.execute(HttpClientRequest.get(url)).pipe(
          Effect.flatMap((response) =>
            response.status >= 200 && response.status < 300
              ? Effect.succeed(response)
              : Effect.ignore(response.text).pipe(Effect.andThen(Effect.fail(`${url} answered ${response.status}`)))
          ),
          Effect.mapError((error) => (typeof error === "string" ? error : `${url}: ${error.message}`))
        )

      // The index, kept a day once fetched; a failed fetch is tried again at the next ask.
      const index = yield* Effect.cachedWithTTL(
        get(`${base}index.json`).pipe(
          Effect.flatMap((response) => response.json),
          Effect.map(handChartIndexOf),
          Effect.mapError((error) => (typeof error === "string" ? error : `The hand-chart index: ${error.message}`)),
          Effect.withSpan("HandCharts.index")
        ),
        (exit) => (Exit.isSuccess(exit) ? "1 day" : 0)
      )

      const candidates = (videoId: string) =>
        Effect.gen(function* () {
          if (!isSongId(videoId)) return []
          const song = yield* catalog.getById(videoId).pipe(
            Effect.map((found) => ({ title: found.title, artist: found.artists[0]?.name ?? "" })),
            Effect.catchTag("SongNotFound", () => Effect.succeed({ title: "", artist: "" })),
            Effect.mapError((error) => `${error._tag}: ${error.message}`)
          )
          const entries = handChartCandidates(yield* index, videoId, song)
          return yield* Effect.forEach(entries, (entry) =>
            get(`${base}${encodeURIComponent(entry.id)}.txt`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.mapError((error) => (typeof error === "string" ? error : `${entry.id}.txt: ${error.message}`)),
              Effect.map((text): HandChartFile => ({ entry, text }))
            )
          )
        }).pipe(Effect.withSpan("HandCharts.candidates", { attributes: { videoId } }))

      return HandCharts.of({ candidates })
    })
  )

  /** No hand-made charts: every song is charted from its vocals. */
  static readonly layerNone = Layer.succeed(HandCharts)(HandCharts.of({ candidates: () => Effect.succeed([]) }))
}
