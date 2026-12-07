import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { isVideoId } from "../audio/audio.ts"
import { requestedBytes } from "../audio/routes.ts"
import { VideoStore } from "./store.ts"

/*
 * `GET /video/:musicVideoId`: a music video's picture (H.264 in MP4, no
 * sound) for the TV to play muted behind the lyrics, with byte ranges so it
 * can seek. 404 until the server has downloaded it (the TV asks
 * `GET /karaoke/:videoId/video` first, which says when it's there).
 *
 * A plain `HttpRouter` route, as `/audio/:videoId` is: it answers with raw
 * bytes, 200, 206 or 416, and is used as a <video>'s `src`.
 */

/** A video's picture never changes, so browsers may keep it for good. */
const CACHE_CONTROL = "public, max-age=31536000, immutable"
const CONTENT_TYPE = "video/mp4"

const serveVideo = (store: VideoStore["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const params = yield* HttpRouter.params
    const videoId = params.musicVideoId ?? ""
    if (!isVideoId(videoId)) return HttpServerResponse.text("Not a video id", { status: 400 })
    const maybeFile = yield* store.file(videoId)
    if (Option.isNone(maybeFile)) return HttpServerResponse.text("No such video on this server", { status: 404 })
    const { path, size } = maybeFile.value
    const headers = { "accept-ranges": "bytes", "cache-control": CACHE_CONTROL }
    const unreadable = Effect.orElseSucceed(() => HttpServerResponse.text("Reading the video failed", { status: 500 }))
    return yield* Option.match(requestedBytes(request.headers.range, size), {
      onNone: () => HttpServerResponse.file(path, { status: 200, headers, contentType: CONTENT_TYPE }).pipe(unreadable),
      onSome: Option.match({
        onNone: () =>
          Effect.succeed(HttpServerResponse.empty({ status: 416, headers: { "content-range": `bytes */${size}` } })),
        onSome: ({ start, end }) =>
          HttpServerResponse.file(path, {
            status: 206,
            headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}` },
            contentType: CONTENT_TYPE,
            offset: start,
            bytesToRead: end - start + 1
          }).pipe(unreadable)
      })
    })
  })

/** `GET /video/:musicVideoId`. Needs `VideoStore`. */
export const VideoRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const store = yield* VideoStore
    yield* router.add("GET", "/video/:musicVideoId", serveVideo(store))
  })
)
