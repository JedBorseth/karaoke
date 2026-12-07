import {
  Array as Arr,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { isVideoId } from "../audio/audio.ts"
import { KILL_GRACE } from "../karaoke/jobs.ts"
import { dropStrayTemps, tempPath, thisProcess } from "../karaoke/temp.ts"

/*
 * Music videos' pictures on disk (`<KARAOKE_DATA_DIR>/videos/<id>.mp4`),
 * for the TV to play muted: the video alone, H.264 in MP4 (every TV's
 * browser decodes it in hardware), at most `MUSIC_VIDEO_HEIGHT` lines tall
 * (720 by default). yt-dlp downloads each one whole before it is served.
 *
 * A video is 50 to 200 MB, so they are not kept for good: past
 * `MUSIC_VIDEO_CACHE_GB` (10 by default) the least recently played go,
 * never one the queue is about to play.
 */

export class VideoUnavailable extends Schema.TaggedError<VideoUnavailable>()("VideoUnavailable", {
  videoId: Schema.String,
  message: Schema.String
}) {}

export interface VideoFile {
  readonly path: string
  readonly size: number
}

export class VideoStore extends Context.Service<
  VideoStore,
  {
    /** The video's picture on disk, if it is there. Counts as played, for keeping it. */
    readonly file: (videoId: string) => Effect.Effect<Option.Option<VideoFile>>
    /** Downloads the video's picture unless it is on disk already. */
    readonly ensure: (videoId: string) => Effect.Effect<VideoFile, VideoUnavailable>
    /** Deletes the video's picture (one that turned out not to be the music video). */
    readonly drop: (videoId: string) => Effect.Effect<void>
    /** The videos the queue will play: never dropped. Replaces the last set. */
    readonly protect: (videoIds: ReadonlyArray<string>) => Effect.Effect<void>
  }
>()("karaoke/VideoStore") {
  /** No videos, ever. For tests and in-process servers. */
  static readonly layerNone = Layer.succeed(VideoStore)(
    VideoStore.of({
      file: () => Effect.succeedNone,
      ensure: (videoId) => Effect.fail(new VideoUnavailable({ videoId, message: "This server keeps no videos" })),
      drop: () => Effect.void,
      protect: () => Effect.void
    })
  )
}

const EXTENSION = ".mp4"
const DOWNLOAD_TIMEOUT = Duration.minutes(15)
/** Evicting stops once the videos are this far under their limit. */
const EVICT_TO_FRACTION = 0.9
const GIGABYTE = 1024 * 1024 * 1024

/** yt-dlp's format for a video's picture alone, H.264 in MP4, at most `height` lines. */
export const videoFormat = (height: number): string =>
  `bv[vcodec^=avc1][ext=mp4][height<=${height}]/bv[ext=mp4][height<=${height}]`

export interface StoredVideo {
  readonly videoId: string
  readonly size: number
  /** When it was last played (or saved). */
  readonly usedAt: number
}

/** The videos to delete so the rest fit in `maxBytes`: never a protected one, the least recently used first. */
export const videosToEvict = (
  videos: ReadonlyArray<StoredVideo>,
  protectedIds: ReadonlySet<string>,
  maxBytes: number
): ReadonlyArray<StoredVideo> => {
  let remaining = videos.reduce((sum, video) => sum + video.size, 0)
  if (remaining <= maxBytes) return []
  const target = maxBytes * EVICT_TO_FRACTION
  const candidates = Arr.filter(videos, (video) => !protectedIds.has(video.videoId)).toSorted(
    (a, b) => a.usedAt - b.usedAt
  )
  return Arr.takeWhile(candidates, (video) => {
    if (remaining <= target) return false
    remaining -= video.size
    return true
  })
}

const lastLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1) ?? ""

/** Videos under `KARAOKE_DATA_DIR`, downloaded by yt-dlp (`YTDLP_PATH`, as the audio is). */
export const VideoStoreLive = Layer.effect(VideoStore)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
    const ytDlp = yield* Config.String("YTDLP_PATH").pipe(Config.withDefault("yt-dlp"))
    const jsRuntime = yield* Config.String("YTDLP_JS_RUNTIME").pipe(Config.withDefault("node"))
    const height = yield* Config.Int("MUSIC_VIDEO_HEIGHT").pipe(Config.withDefault(720))
    const maxBytes = (yield* Config.Number("MUSIC_VIDEO_CACHE_GB").pipe(Config.withDefault(10))) * GIGABYTE
    const directory = path.resolve(dataDir, "videos")
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
    // Downloads a server that is gone left half done.
    yield* dropStrayTemps(fs, path, directory)

    let protectedIds: ReadonlySet<string> = new Set()
    const downloading = new Map<string, Deferred.Deferred<VideoFile, VideoUnavailable>>()
    const videoPath = (videoId: string) => path.join(directory, videoId + EXTENSION)

    const stored = (videoId: string): Effect.Effect<Option.Option<VideoFile>> =>
      isVideoId(videoId)
        ? fs.stat(videoPath(videoId)).pipe(
            Effect.map((info) => ({ path: videoPath(videoId), size: Number(info.size) })),
            Effect.option
          )
        : Effect.succeedNone

    const evict = Effect.gen(function* () {
      const names = Arr.filter(yield* fs.readDirectory(directory), (name) => name.endsWith(EXTENSION))
      const videos = Arr.getSomes(
        yield* Effect.forEach(names, (name) =>
          fs.stat(path.join(directory, name)).pipe(
            Effect.map(
              (info): StoredVideo => ({
                videoId: name.slice(0, -EXTENSION.length),
                size: Number(info.size),
                usedAt: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() })
              })
            ),
            Effect.option
          )
        )
      )
      yield* Effect.forEach(
        videosToEvict(videos, protectedIds, maxBytes),
        (video) =>
          Effect.andThen(
            Effect.ignore(fs.remove(videoPath(video.videoId))),
            Effect.logInfo("Dropped a music video to keep the videos under their limit", video.videoId)
          ),
        { discard: true }
      )
    }).pipe(Effect.ignore)

    const download = (videoId: string): Effect.Effect<VideoFile, VideoUnavailable> =>
      Effect.gen(function* () {
        const target = videoPath(videoId)
        // A folder of its own: yt-dlp names what it writes, and this way a
        // half-done download is a temp the next server sweeps up.
        const temporary = tempPath(target, thisProcess)
        const written = path.join(temporary, `video${EXTENSION}`)
        yield* fs
          .makeDirectory(temporary, { recursive: true })
          .pipe(Effect.mapError((error) => new VideoUnavailable({ videoId, message: error.message })))
        const run = Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(
              ytDlp,
              [
                "--js-runtimes",
                jsRuntime,
                "--no-playlist",
                "--no-warnings",
                "--no-progress",
                "--no-part",
                "--format",
                videoFormat(height),
                "--output",
                written,
                `https://www.youtube.com/watch?v=${videoId}`
              ],
              { forceKillAfter: KILL_GRACE }
            )
          )
          const [stderr, exitCode] = yield* Effect.all(
            [Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode, Stream.runDrain(handle.stdout)],
            { concurrency: "unbounded" }
          )
          return { stderr, exitCode }
        }).pipe(Effect.scoped)
        const { stderr, exitCode } = yield* run.pipe(
          Effect.timeoutOrElse({
            duration: DOWNLOAD_TIMEOUT,
            orElse: () => Effect.fail(new VideoUnavailable({ videoId, message: "Downloading the video took too long" }))
          }),
          Effect.catchTag("PlatformError", (error) =>
            Effect.fail(new VideoUnavailable({ videoId, message: `Running yt-dlp failed: ${error.message}` }))
          ),
          Effect.tapError(() => Effect.ignore(fs.remove(temporary, { recursive: true, force: true })))
        )
        if (exitCode !== 0) {
          yield* Effect.ignore(fs.remove(temporary, { recursive: true, force: true }))
          return yield* new VideoUnavailable({
            videoId,
            message: lastLine(stderr) || `yt-dlp exited with code ${exitCode}`
          })
        }
        yield* fs.rename(written, target).pipe(
          Effect.mapError((error) => new VideoUnavailable({ videoId, message: error.message })),
          Effect.ensuring(Effect.ignore(fs.remove(temporary, { recursive: true, force: true })))
        )
        yield* evict
        const saved = yield* stored(videoId)
        if (Option.isNone(saved)) {
          return yield* new VideoUnavailable({ videoId, message: "The downloaded video is gone" })
        }
        return saved.value
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.ignore(fs.remove(tempPath(videoPath(videoId), thisProcess), { recursive: true, force: true }))
        ),
        Effect.withSpan("VideoStore.download", { attributes: { videoId } })
      )

    const ensure = (videoId: string): Effect.Effect<VideoFile, VideoUnavailable> =>
      Effect.gen(function* () {
        if (!isVideoId(videoId)) return yield* new VideoUnavailable({ videoId, message: "Not a video id" })
        const onDisk = yield* stored(videoId)
        if (Option.isSome(onDisk)) return onDisk.value
        const running = downloading.get(videoId)
        if (running !== undefined) return yield* Deferred.await(running)
        const done = yield* Deferred.make<VideoFile, VideoUnavailable>()
        downloading.set(videoId, done)
        return yield* download(videoId).pipe(
          Effect.exit,
          Effect.tap((exit) => Deferred.done(done, exit)),
          Effect.ensuring(Effect.sync(() => downloading.delete(videoId))),
          Effect.flatten
        )
      })

    return VideoStore.of({
      file: (videoId) =>
        Effect.tap(stored(videoId), (found) =>
          Option.isSome(found) ? Effect.ignore(fs.utimes(found.value.path, new Date(), new Date())) : Effect.void
        ),
      ensure,
      drop: (videoId) =>
        isVideoId(videoId) ? Effect.ignore(fs.remove(videoPath(videoId), { force: true })) : Effect.void,
      protect: (videoIds) =>
        Effect.sync(() => {
          protectedIds = new Set(videoIds)
        })
    })
  })
)
