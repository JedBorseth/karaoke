// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Cache, Config, Context, Duration, Effect, Exit, Layer, Option, Schema, Semaphore, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/*
 * Finds a song's audio on YouTube Music. yt-dlp resolves the AAC stream
 * (itag 140), using the proof-of-origin token server on this machine (see
 * README "Server setup"). YouTube only accepts a fresh link a few seconds
 * after issuing it (`available_at`), so resolving waits for that. Links are
 * cached until shortly before they expire. `AudioStore` downloads them.
 */

/** yt-dlp could not produce a playable audio stream for a song. */
export class AudioUnavailableError extends Schema.TaggedError<AudioUnavailableError>()("AudioUnavailableError", {
  videoId: Schema.String,
  message: Schema.String
}) {}

export interface ResolvedAudio {
  readonly url: string
  /** The links only work with the same headers yt-dlp used (User-Agent). */
  readonly headers: Readonly<Record<string, string>>
  readonly maybeSize: Option.Option<number>
  readonly expiresAt: number
}

/** The parts of yt-dlp's `--dump-json` output this needs. */
const YtDlpFormat = Schema.Struct({
  url: Schema.String,
  filesize: Schema.optional(Schema.NullOr(Schema.Number)),
  filesize_approx: Schema.optional(Schema.NullOr(Schema.Number)),
  http_headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** YouTube refuses the link until this time (epoch seconds). */
  available_at: Schema.optional(Schema.NullOr(Schema.Number))
})
const decodeYtDlpFormat = Schema.decodeUnknownEffect(Schema.fromJsonString(YtDlpFormat))

/** AAC in MP4: every browser can play it. */
const FORMAT = "140/bestaudio[ext=m4a]"
const RESOLVE_CONCURRENCY = 3
const RESOLVE_TIMEOUT = Duration.minutes(2)
const CACHE_CAPACITY = 200
const EXPIRY_MARGIN_MS = 10 * 60 * 1000
const FAILURE_TTL = Duration.seconds(30)
const DEFAULT_URL_LIFETIME_MS = 60 * 60 * 1000
/** What a YouTube video id looks like; also keeps ids safe as file names. */
export const VIDEO_ID = /^[\w-]{6,20}$/

export const isVideoId = (value: string): boolean => VIDEO_ID.test(value)

/** When a googlevideo link stops working (its `expire` parameter), in epoch ms. */
export const expiresAtFromUrl = (url: string, now: number): number => {
  const maybeExpire = Number(new URL(url).searchParams.get("expire"))
  return Number.isFinite(maybeExpire) && maybeExpire > 0 ? maybeExpire * 1000 : now + DEFAULT_URL_LIFETIME_MS
}

/** The last line yt-dlp wrote to stderr, which holds its error. */
const lastLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1) ?? ""

export class AudioSource extends Context.Service<
  AudioSource,
  {
    readonly resolve: (videoId: string) => Effect.Effect<ResolvedAudio, AudioUnavailableError>
    readonly invalidate: (videoId: string) => Effect.Effect<void>
    /** Whether a link (or a recent failure) is cached, so `resolve` runs no yt-dlp. */
    readonly isResolved: (videoId: string) => Effect.Effect<boolean>
  }
>()("karaoke/AudioSource") {}

/**
 * Runs yt-dlp (`YTDLP_PATH`, default `yt-dlp` on PATH) with
 * `--js-runtimes $YTDLP_JS_RUNTIME` (default `node`). Building the layer
 * never runs yt-dlp, so the server starts without it; resolving then fails
 * with a message saying what's missing.
 */
export const AudioSourceLive = Layer.effect(
  AudioSource,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const ytDlp = yield* Config.String("YTDLP_PATH").pipe(Config.withDefault("yt-dlp"))
    const jsRuntime = yield* Config.String("YTDLP_JS_RUNTIME").pipe(Config.withDefault("node"))
    const semaphore = yield* Semaphore.make(RESOLVE_CONCURRENCY)

    const runYtDlp = (videoId: string) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(ytDlp, [
            "--js-runtimes",
            jsRuntime,
            "--no-playlist",
            "--no-warnings",
            "--format",
            FORMAT,
            "--dump-json",
            `https://music.youtube.com/watch?v=${videoId}`
          ])
        )
        const [stdout, stderr] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
          { concurrency: 2 }
        )
        const exitCode = yield* handle.exitCode
        return { stdout, stderr, exitCode }
      }).pipe(Effect.scoped)

    const lookup = (videoId: string) =>
      Effect.gen(function* () {
        const result = yield* runYtDlp(videoId).pipe(
          semaphore.withPermits(1),
          Effect.timeoutOrElse({
            duration: RESOLVE_TIMEOUT,
            orElse: () => Effect.fail(new AudioUnavailableError({ videoId, message: "yt-dlp took too long to answer" }))
          }),
          Effect.catchTag("PlatformError", (error) =>
            Effect.fail(
              new AudioUnavailableError({
                videoId,
                message:
                  error.reason._tag === "NotFound"
                    ? `yt-dlp is not installed (tried "${ytDlp}"); set YTDLP_PATH, see the README's "Server setup"`
                    : `Running yt-dlp failed: ${error.message}`
              })
            )
          )
        )
        if (result.exitCode !== 0) {
          return yield* new AudioUnavailableError({
            videoId,
            message: lastLine(result.stderr) || `yt-dlp exited with code ${result.exitCode}`
          })
        }
        const format = yield* decodeYtDlpFormat(result.stdout.trim()).pipe(
          Effect.mapError(() => new AudioUnavailableError({ videoId, message: "yt-dlp returned no audio stream" }))
        )
        const now = Date.now()
        const waitMs = (format.available_at ?? 0) * 1000 - now
        if (waitMs > 0) yield* Effect.sleep(Duration.millis(waitMs))
        return {
          url: format.url,
          headers: format.http_headers ?? {},
          maybeSize: Option.fromNullishOr(format.filesize ?? format.filesize_approx),
          expiresAt: expiresAtFromUrl(format.url, now)
        } satisfies ResolvedAudio
      }).pipe(Effect.withSpan("AudioSource.resolve", { attributes: { videoId } }))

    const cache = yield* Cache.makeWith(lookup, {
      capacity: CACHE_CAPACITY,
      timeToLive: Exit.match({
        onFailure: () => FAILURE_TTL,
        onSuccess: (audio) => Duration.millis(Math.max(60_000, audio.expiresAt - Date.now() - EXPIRY_MARGIN_MS))
      })
    })

    return AudioSource.of({
      resolve: (videoId) => Cache.get(cache, videoId),
      invalidate: (videoId) => Cache.invalidate(cache, videoId),
      isResolved: (videoId) => Cache.has(cache, videoId)
    })
  })
)
