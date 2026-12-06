// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Effect, Option, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Loudness } from "../analysis/loudness.ts"
import { isVideoId } from "./audio.ts"
import { AudioStore, type SongSource } from "./audioStore.ts"

/*
 * `GET /audio/:videoId`: a song's AAC audio (audio/mp4) for the TV's player,
 * with byte ranges so the browser can seek. It plays while it downloads,
 * then straight from disk.
 *
 * `GET /audio/:videoId/loudness`: the song's EBU R128 integrated loudness,
 * true peak and playback gain (`@karaoke/api` `Loudness`), measured once with
 * ffmpeg and cached next to the audio file.
 *
 * These are plain `HttpRouter` routes, not part of the `HttpApi` contract:
 * `/audio/:videoId` answers with raw bytes, 206 partial content or 416
 * depending on the Range header, and streams from a download still in
 * progress. HttpApi's schema-typed responses don't model any of that, and
 * clients use it as a URL for an <audio> element, not through the typed client.
 */

/** A song's audio never changes, so browsers may keep it for good. */
const CACHE_CONTROL = "public, max-age=31536000, immutable"
const RANGE = /^bytes=(\d*)-(\d*)$/

export type ByteRange = Readonly<{ start: number; end: number }>

/**
 * The bytes a Range header asks for, clamped to the file. `None` means no
 * usable range (send the whole file); `Some(None)` means it cannot be met
 * (416).
 */
export const requestedBytes = (header: string | undefined, size: number): Option.Option<Option.Option<ByteRange>> => {
  const match = header === undefined ? null : RANGE.exec(header.trim())
  if (match === null) return Option.none()
  const first = match[1] ?? ""
  const last = match[2] ?? ""
  if (first === "" && last === "") return Option.none()
  const start = first === "" ? Math.max(0, size - Number(last)) : Number(first)
  const end = first === "" || last === "" ? size - 1 : Math.min(Number(last), size - 1)
  return Option.some(start <= end && start < size ? Option.some({ start, end }) : Option.none())
}

/** The bytes `start` through `end` of a song, from disk or as they arrive. */
const songBody = (
  source: SongSource,
  start: number,
  end: number,
  options: { status: number; headers: Record<string, string> }
) =>
  source._tag === "Stored"
    ? HttpServerResponse.file(source.path, {
        ...options,
        contentType: "audio/mp4",
        offset: start,
        bytesToRead: end - start + 1
      })
    : Effect.succeed(
        HttpServerResponse.stream(
          Stream.fromAsyncIterable(source.download.read(start, end), (cause) => cause),
          { ...options, contentType: "audio/mp4", contentLength: end - start + 1 }
        )
      )

const unavailable = (message: string) => HttpServerResponse.text(`Audio unavailable: ${message}`, { status: 502 })

/**
 * A song's bytes for a player: the whole song (200), or the range its Range
 * header asks for (206), or 416 when that range is past the end.
 */
const rangedResponse = (source: SongSource, range: string | undefined, cacheControl: string) => {
  const size = source._tag === "Stored" ? source.size : source.download.size
  const headers = { "accept-ranges": "bytes", "cache-control": cacheControl }
  const orUnavailable = Effect.orElseSucceed(() => unavailable("reading the song failed"))
  return Option.match(requestedBytes(range, size), {
    onNone: () => songBody(source, 0, size - 1, { status: 200, headers }).pipe(orUnavailable),
    onSome: Option.match({
      onNone: () =>
        Effect.succeed(HttpServerResponse.empty({ status: 416, headers: { "content-range": `bytes */${size}` } })),
      onSome: ({ start, end }) =>
        songBody(source, start, end, {
          status: 206,
          headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}` }
        }).pipe(orUnavailable)
    })
  })
}

/** An AAC file on disk (audio/mp4) with byte ranges, as `/audio/:videoId` serves songs. */
export const audioFileResponse = (file: string, size: number, range: string | undefined, cacheControl: string) =>
  rangedResponse({ _tag: "Stored", path: file, size }, range, cacheControl)

const serveSong = (store: AudioStore["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const params = yield* HttpRouter.params
    const videoId = params.videoId ?? ""
    if (!isVideoId(videoId)) {
      return HttpServerResponse.text("Not a video id", { status: 400 })
    }
    const opened = yield* store.open(videoId).pipe(
      Effect.tapError((error) => Effect.logWarning("Audio unavailable", videoId, error.message)),
      Effect.result
    )
    if (opened._tag === "Failure") return unavailable(opened.failure.message)
    return yield* rangedResponse(opened.success, request.headers.range, CACHE_CONTROL)
  })

const serveLoudness = (store: AudioStore["Service"], loudness: Loudness["Service"]) =>
  Effect.gen(function* () {
    const params = yield* HttpRouter.params
    const videoId = params.videoId ?? ""
    if (!isVideoId(videoId)) {
      return HttpServerResponse.text("Not a video id", { status: 400 })
    }
    const ensured = yield* store.ensure(videoId).pipe(
      Effect.tapError((error) => Effect.logWarning("Audio unavailable", videoId, error.message)),
      Effect.result
    )
    if (ensured._tag === "Failure") return unavailable(ensured.failure.message)
    const measured = yield* loudness.measure(ensured.success).pipe(
      Effect.tapError((error) => Effect.logWarning("Loudness unavailable", videoId, error.message)),
      Effect.result
    )
    if (measured._tag === "Failure") {
      return HttpServerResponse.text(`Loudness unavailable: ${measured.failure.message}`, { status: 502 })
    }
    return HttpServerResponse.jsonUnsafe(measured.success, { headers: { "cache-control": CACHE_CONTROL } })
  })

/** `GET /audio/:videoId` and `GET /audio/:videoId/loudness`. Needs `AudioStore` and `Loudness`. */
export const AudioRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const store = yield* AudioStore
    const loudness = yield* Loudness
    yield* router.add("GET", "/audio/:videoId", serveSong(store))
    yield* router.add("GET", "/audio/:videoId/loudness", serveLoudness(store, loudness))
  })
)
