import { Api, KaraokeTrackNotReady, type SongId } from "@karaoke/api"
import { Effect, Option } from "effect"
import { HttpPlatform } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { audioFileResponse } from "../audio/routes.ts"
import type { KaraokePart } from "./cache.ts"
import { chartFor } from "./chart.ts"
import { KaraokePrep } from "./service.ts"

/*
 * `GET /karaoke/:videoId/instrumental.m4a` and `/vocals.m4a`: a separated
 * song's backing track and its vocals, with byte ranges like
 * `/audio/:videoId`. 404 (`KaraokeTrackNotReady`) until the song's prep
 * status is `Ready`. `GET /karaoke/:videoId/chart` is its melody and word
 * timing, in the key asked for.
 */

/** A track can be made again (a new separation version), so browsers keep it a day, not for good. */
const CACHE_CONTROL = "public, max-age=86400"

/** Needs `KaraokePrep`. */
export const KaraokeHandlers = HttpApiBuilder.group(
  Api,
  "karaoke",
  Effect.fn(function* (handlers) {
    const prep = yield* KaraokePrep
    // Serving a file needs the platform; handlers get it here, once.
    const platform = yield* HttpPlatform.HttpPlatform
    const serve =
      (part: KaraokePart) =>
      ({
        params,
        headers
      }: {
        readonly params: { readonly videoId: SongId }
        readonly headers: { readonly range?: string | undefined }
      }) =>
        Effect.gen(function* () {
          const maybeFile = yield* prep.file(params.videoId, part)
          if (Option.isNone(maybeFile)) return yield* new KaraokeTrackNotReady({ videoId: params.videoId })
          return yield* audioFileResponse(maybeFile.value.path, maybeFile.value.size, headers.range, CACHE_CONTROL)
        }).pipe(Effect.provideService(HttpPlatform.HttpPlatform, platform))
    return handlers.handleAll({
      instrumental: serve("instrumental"),
      vocals: serve("vocals"),
      chart: ({ params, query }) =>
        Effect.gen(function* () {
          const maybeChart = yield* prep.chart(params.videoId)
          if (Option.isNone(maybeChart)) return yield* new KaraokeTrackNotReady({ videoId: params.videoId })
          return chartFor(params.videoId, maybeChart.value, query.keyShift ?? 0)
        })
    })
  })
)
