import { Api, KaraokeTrackNotReady, ShiftedTrackNotReady, ShowNotReady, type SongId } from "@karaoke/api"
import { Effect, Option } from "effect"
import { HttpPlatform } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { audioFileResponse } from "../audio/routes.ts"
import { MusicVideos } from "../video/service.ts"
import type { KaraokePart } from "./cache.ts"
import { chartFor } from "./chart.ts"
import { KeyShifts } from "./keyService.ts"
import type { KeySource } from "./keys.ts"
import { KaraokePrep } from "./service.ts"

/*
 * `GET /karaoke/:videoId/instrumental.m4a` and `/vocals.m4a`: a separated
 * song's backing track and its vocals, with byte ranges like
 * `/audio/:videoId`. 404 (`KaraokeTrackNotReady`) until the song's prep
 * status is `Ready`. `GET /karaoke/:videoId/chart` is its melody and word
 * timing, in the key asked for, and `GET /karaoke/:videoId/show` its show
 * (the TV's visuals' cues), once worked out. `GET /karaoke/:videoId/video`
 * is its music video, lined up with it (`../video/`).
 *
 * `/karaoke/:videoId/keys/:keyShift/{instrumental,original}.m4a`: the
 * backing track moved to another key, rendered for queue entries that ask
 * for it. 404 (`ShiftedTrackNotReady`) until rendered.
 */

/** A track can be made again (a new separation version), so browsers keep it a day, not for good. */
const CACHE_CONTROL = "public, max-age=86400"

/** Needs `KaraokePrep`, `KeyShifts` and `MusicVideos`. */
export const KaraokeHandlers = HttpApiBuilder.group(
  Api,
  "karaoke",
  Effect.fn(function* (handlers) {
    const prep = yield* KaraokePrep
    const keys = yield* KeyShifts
    const musicVideos = yield* MusicVideos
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
    const serveShifted =
      (source: KeySource) =>
      ({
        params,
        headers
      }: {
        readonly params: { readonly videoId: SongId; readonly keyShift: number }
        readonly headers: { readonly range?: string | undefined }
      }) =>
        Effect.gen(function* () {
          const maybeFile = yield* keys.file(params.videoId, params.keyShift, source)
          if (Option.isNone(maybeFile)) {
            return yield* new ShiftedTrackNotReady({ videoId: params.videoId, keyShift: params.keyShift })
          }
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
        }),
      show: ({ params }) =>
        Effect.flatMap(prep.show(params.videoId), (show) =>
          Option.isSome(show) ? Effect.succeed(show.value) : Effect.fail(new ShowNotReady({ videoId: params.videoId }))
        ),
      musicVideo: ({ params }) => musicVideos.get(params.videoId),
      shiftedInstrumental: serveShifted("instrumental"),
      shiftedOriginal: serveShifted("original")
    })
  })
)
