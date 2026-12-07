import { fileURLToPath } from "node:url"
import { MusicVideo, MusicVideoNotReady, NoMusicVideo, type Song, type SongId } from "@karaoke/api"
import {
  Array as Arr,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Queue as EffectQueue,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { AudioStore } from "../audio/audioStore.ts"
import { Catalog } from "../catalog/index.ts"
import { ffmpegRun } from "../karaoke/ffmpeg.ts"
import { KILL_GRACE, processStopping } from "../karaoke/jobs.ts"
import { dropStrayTemps, tempPath, thisProcess } from "../karaoke/temp.ts"
import { Queue } from "../Queue.ts"
import { rankedCandidates, type VideoCandidate } from "./candidates.ts"
import { type MatchResult, MatchResultJson, MatchRunnerArgsJson } from "./matchRunnerArgs.ts"
import { frameMotion, isStillPicture, MOTION_GAP_SECONDS, MOTION_HEIGHT, MOTION_WIDTH, motionTimes } from "./motion.ts"
import { VideoSearch } from "./search.ts"
import { VideoStore } from "./store.ts"

/*
 * Each queued song's official music video, for the TV to play behind the
 * lyrics. One worker takes the queue's songs in order (and any song the TV
 * asks about): it finds the video (`search.ts`, `candidates.ts`), lines its
 * sound up with the song's in a process of its own (`matchRunner.ts`), and
 * downloads its picture (`store.ts`), passing over a still picture over
 * the song's sound (`motion.ts`) for the next video. What it found, or why there is no
 * video, is kept by the song (`<KARAOKE_DATA_DIR>/videos/matches/<id>.json`),
 * so each song is looked at once. A song with no video is looked at again
 * after a week: its artist may have put one out.
 *
 * It runs beside the backing tracks, never in their way: its yt-dlp runs
 * are its own, and lining up takes a few seconds of one core at the lowest
 * priority. It stops with the server, as the karaoke jobs do.
 */

export class MusicVideos extends Context.Service<
  MusicVideos,
  {
    /** The song's music video once it is found, lined up and downloaded. */
    readonly get: (videoId: SongId) => Effect.Effect<MusicVideo, MusicVideoNotReady | NoMusicVideo>
  }
>()("karaoke/MusicVideos") {
  /** No music videos: for tests, in-process servers and `KARAOKE_MUSIC_VIDEOS=off`. */
  static readonly layerNone = Layer.succeed(MusicVideos)(
    MusicVideos.of({
      get: (videoId) => Effect.fail(new NoMusicVideo({ videoId, reason: "This server doesn't look for music videos" }))
    })
  )
}

/** Changes when matches come out differently, so old ones are made again. */
export const MATCH_VERSION = 2
/** A song found without a video is looked at again after this long. */
const RETRY_NONE = Duration.days(7)
/** After a failure that may pass (YouTube, yt-dlp), the song waits this long. */
const RETRY_FAILURE = Duration.minutes(10)
const MATCH_TIMEOUT = Duration.minutes(5)
/** Songs (and videos) past this are cut here for lining up. */
const MAX_SECONDS = 15 * 60
/** The videos tried for a song: one may not line up, or be a still over the song's sound. */
const MAX_TRIES = 3
/** Videos lining up worse than this are not shown. */
const MIN_CONFIDENCE = 0.35

const StoredMatch = Schema.Struct({
  version: Schema.Number,
  madeAt: Schema.Number,
  result: Schema.Union([
    Schema.TaggedStruct("Found", { video: MusicVideo }),
    Schema.TaggedStruct("None", { reason: Schema.String })
  ])
})
type StoredMatch = typeof StoredMatch.Type
const StoredMatchJson = Schema.fromJsonString(Schema.toCodecJson(StoredMatch))
const decodeStored = Schema.decodeUnknownOption(StoredMatchJson)
const encodeStored = Schema.encodeSync(StoredMatchJson)

/** A kept match still good at `now`: this version, and a "none" not too old to trust. */
export const isCurrent = (stored: StoredMatch, now: number): boolean =>
  stored.version === MATCH_VERSION &&
  (stored.result._tag === "Found" || now - stored.madeAt < Duration.toMillis(RETRY_NONE))

export class LookFailed extends Schema.TaggedError<LookFailed>()("LookFailed", { message: Schema.String }) {}

/** Lines up a music video's sound with its song's, and sees whether its picture moves. */
export class VideoMatcher extends Context.Service<
  VideoMatcher,
  {
    /** Lines up the sound of `video` with `song`'s, from their audio files. */
    readonly lineUp: (song: string, video: string) => Effect.Effect<MatchResult, LookFailed>
    /** How much the picture in `video` (a file `seconds` long) moves at each place looked at (`motion.ts`). */
    readonly motion: (video: string, seconds: number) => Effect.Effect<ReadonlyArray<number>, LookFailed>
  }
>()("karaoke/VideoMatcher") {
  /** In the match runner (`matchRunner.ts`), a process of its own at the lowest priority, with ffmpeg (`FFMPEG_PATH`). */
  static readonly layer = Layer.effect(VideoMatcher)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const ffmpeg = yield* Config.String("FFMPEG_PATH").pipe(Config.withDefault("ffmpeg"))
      const runner = fileURLToPath(new URL("./matchRunner.ts", import.meta.url))
      /** Two grey frames, `MOTION_GAP_SECONDS` apart from `at`, shrunk to `MOTION_WIDTH` × `MOTION_HEIGHT`. */
      const framesAt = (video: string, at: number) =>
        ffmpegRun(
          ChildProcess.make(ffmpeg, [
            "-nostdin",
            "-v",
            "error",
            "-ss",
            String(at),
            "-i",
            video,
            "-an",
            "-frames:v",
            "2",
            "-vf",
            `fps=${1 / MOTION_GAP_SECONDS},scale=${MOTION_WIDTH}:${MOTION_HEIGHT},format=gray`,
            "-f",
            "rawvideo",
            "-"
          ]),
          "read the video's frames"
        )
      return VideoMatcher.of({
        motion: (video, seconds) =>
          Effect.forEach(motionTimes(seconds), (at) =>
            Effect.map(framesAt(video, at), (bytes) => {
              const size = MOTION_WIDTH * MOTION_HEIGHT
              return frameMotion(bytes.subarray(0, size), bytes.subarray(size, 2 * size))
            })
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError((error) => new LookFailed({ message: error.message }))
          ),
        lineUp: (song, video) =>
          Effect.gen(function* () {
            const args = Schema.encodeSync(MatchRunnerArgsJson)({ ffmpeg, song, video, maxSeconds: MAX_SECONDS })
            const handle = yield* spawner.spawn(
              ChildProcess.make("nice", ["-n", "19", process.execPath, runner, args], { forceKillAfter: KILL_GRACE })
            )
            const [output, log, exitCode] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(handle.stdout)),
                Stream.mkString(Stream.decodeText(handle.stderr)),
                handle.exitCode
              ],
              { concurrency: "unbounded" }
            )
            if (exitCode !== 0) {
              return yield* new LookFailed({ message: `Lining up the video failed: ${log.trim().slice(-300)}` })
            }
            return yield* Schema.decodeUnknownEffect(MatchResultJson)(output).pipe(
              Effect.mapError(() => new LookFailed({ message: "The match runner answered no match" }))
            )
          }).pipe(
            Effect.scoped,
            Effect.catchTag("PlatformError", (error) => Effect.fail(new LookFailed({ message: error.message }))),
            Effect.timeoutOrElse({
              duration: MATCH_TIMEOUT,
              orElse: () => Effect.fail(new LookFailed({ message: "Lining up the video took too long" }))
            })
          )
      })
    })
  )
}

/** The live worker. Needs the `Queue`, `Catalog`, `AudioStore`, `VideoStore`, `VideoSearch`, `VideoMatcher` and Node services. */
export const MusicVideosLive = Layer.effect(MusicVideos)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const matcher = yield* VideoMatcher
    const audio = yield* AudioStore
    const videos = yield* VideoStore
    const search = yield* VideoSearch
    const catalog = yield* Catalog
    const queue = yield* Queue
    const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
    const directory = path.resolve(dataDir, "videos", "matches")
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
    yield* dropStrayTemps(fs, path, directory)
    const stopping = yield* processStopping

    /** The queue's songs, in order, then songs the TV asked about. */
    let queued: ReadonlyArray<Song> = []
    let asked: ReadonlyArray<SongId> = []
    /** Songs whose last try failed, and when. */
    const failures = new Map<string, { readonly message: string; readonly at: number }>()
    /** The song being looked at now. */
    let working: string | undefined
    const wake = yield* EffectQueue.sliding<void>(1)
    const signal = EffectQueue.offer(wake, undefined)

    const matchPath = (videoId: string) => path.join(directory, `${videoId}.json`)

    const readStored = (videoId: string): Effect.Effect<Option.Option<StoredMatch>> =>
      fs.readFileString(matchPath(videoId)).pipe(
        Effect.map(decodeStored),
        Effect.orElseSucceed(() => Option.none<StoredMatch>())
      )
    const current = (videoId: string) =>
      Effect.map(
        readStored(videoId),
        Option.filter((stored) => isCurrent(stored, Date.now()))
      )

    const writeStored = (videoId: string, result: StoredMatch["result"]) => {
      const target = matchPath(videoId)
      const temporary = tempPath(target, thisProcess)
      const text = encodeStored({ version: MATCH_VERSION, madeAt: Date.now(), result })
      return fs.writeFileString(temporary, text).pipe(
        Effect.andThen(fs.rename(temporary, target)),
        Effect.mapError((error) => new LookFailed({ message: `Saving the match failed: ${error.message}` }))
      )
    }

    /** Lines up `candidate`'s sound with the song's. */
    const lineUp = (song: Song, candidate: VideoCandidate) =>
      Effect.gen(function* () {
        const toLookFailed = (error: { readonly message: string }) => new LookFailed({ message: error.message })
        const songFile = yield* audio.ensure(song.videoId).pipe(Effect.mapError(toLookFailed))
        const videoFile = yield* audio.ensure(candidate.videoId).pipe(Effect.mapError(toLookFailed))
        return yield* matcher.lineUp(songFile, videoFile)
      })

    /** Finds, lines up and keeps the song's music video, or why it has none. */
    const look = (song: Song) =>
      Effect.gen(function* () {
        const candidates = yield* search
          .candidates(song)
          .pipe(
            Effect.mapError((error) => new LookFailed({ message: `Searching for the video failed: ${error.message}` }))
          )
        const acceptable = rankedCandidates(song, candidates)
        if (Arr.isArrayEmpty(acceptable)) {
          yield* Effect.logInfo("No official music video found", song.videoId, song.title)
          return yield* writeStored(song.videoId, { _tag: "None", reason: "No official music video found" })
        }
        let reason = "The video doesn't line up with the song"
        for (const candidate of Arr.take(acceptable, MAX_TRIES)) {
          const { match, videoSeconds } = yield* lineUp(song, candidate)
          if (match._tag === "Lined" && match.confidence >= MIN_CONFIDENCE) {
            // It sounds right; it must show something too, not the cover the whole way.
            const picture = yield* videos
              .ensure(candidate.videoId)
              .pipe(Effect.mapError((error) => new LookFailed({ message: error.message })))
            const motions = yield* matcher.motion(picture.path, videoSeconds)
            if (isStillPicture(motions)) {
              reason = "The only video that lines up is a still picture"
              yield* Effect.logInfo(
                "A music video's picture doesn't move",
                song.videoId,
                candidate.videoId,
                motions.map((m) => m.toFixed(1)).join(" ")
              )
              yield* videos.drop(candidate.videoId)
              continue
            }
            const video: MusicVideo = {
              videoId: song.videoId,
              musicVideoId: candidate.videoId as SongId,
              title: candidate.title,
              duration: Math.round(videoSeconds * 1000) / 1000,
              segments: match.segments,
              confidence: match.confidence
            }
            yield* Effect.logInfo(
              `Lined up the music video (${match.segments.length} segments, ${Math.round(match.coverage * 100)}% of the song, confidence ${match.confidence})`,
              song.videoId,
              candidate.videoId
            )
            return yield* writeStored(song.videoId, { _tag: "Found", video })
          }
          reason =
            match._tag === "Unlined" ? match.reason : `The video lines up too loosely (confidence ${match.confidence})`
          yield* Effect.logInfo("A music video didn't line up", song.videoId, candidate.videoId, reason)
        }
        return yield* writeStored(song.videoId, { _tag: "None", reason })
      })

    /** The next song to look at: one with nothing kept, or a kept video not on disk. */
    const nextSong = Effect.gen(function* () {
      const now = Date.now()
      const order: ReadonlyArray<Song | SongId> = [...queued, ...asked]
      for (const item of order) {
        const videoId = typeof item === "string" ? item : item.videoId
        const failed = failures.get(videoId)
        if (failed !== undefined && now - failed.at < Duration.toMillis(RETRY_FAILURE)) continue
        const kept = yield* current(videoId)
        if (Option.isNone(kept)) return Option.some(item)
        const result = kept.value.result
        if (result._tag === "Found" && Option.isNone(yield* videos.file(result.video.musicVideoId))) {
          return Option.some(item)
        }
      }
      return Option.none<Song | SongId>()
    })

    const work = (item: Song | SongId) =>
      Effect.gen(function* () {
        const song = typeof item === "string" ? yield* catalog.getById(item) : item
        working = song.videoId
        const kept = yield* current(song.videoId)
        if (Option.isNone(kept)) yield* look(song)
        const done = yield* current(song.videoId)
        if (Option.isSome(done) && done.value.result._tag === "Found") {
          yield* videos.ensure(done.value.result.video.musicVideoId)
        }
        failures.delete(song.videoId)
        asked = Arr.filter(asked, (id) => id !== song.videoId)
      }).pipe(
        Effect.catch((error) => {
          const videoId = typeof item === "string" ? item : item.videoId
          const message = "message" in error ? String(error.message) : String(error)
          return Effect.andThen(
            Effect.logWarning("Finding the music video failed", videoId, message),
            Effect.sync(() => failures.set(videoId, { message, at: Date.now() }))
          )
        }),
        Effect.ensuring(Effect.sync(() => (working = undefined))),
        Effect.withSpan("MusicVideos.work")
      )

    const worker = Effect.gen(function* () {
      const maybeItem = yield* nextSong
      if (Option.isNone(maybeItem)) {
        // Asleep until the queue changes, the TV asks, or a failure's wait is over.
        yield* Effect.raceFirst(EffectQueue.take(wake), Effect.sleep(RETRY_FAILURE))
        return
      }
      yield* work(maybeItem.value)
    }).pipe(Effect.forever)

    // Stops at once when the server is told to, as the karaoke jobs do.
    yield* Effect.forkScoped(Effect.raceFirst(worker, Deferred.await(stopping)))

    const protectQueued = Effect.gen(function* () {
      const kept = yield* Effect.forEach(queued, (song) => current(song.videoId))
      yield* videos.protect(
        Arr.getSomes(kept).flatMap((stored) =>
          stored.result._tag === "Found" ? [stored.result.video.musicVideoId] : []
        )
      )
    })
    const onQueue = (songs: ReadonlyArray<Song>) =>
      Effect.gen(function* () {
        queued = Arr.dedupeWith(songs, (a, b) => a.videoId === b.videoId)
        yield* protectQueued
        yield* signal
      })
    yield* queue.changes.pipe(
      Stream.runForEach((entries) => onQueue(entries.map((entry) => entry.song))),
      Effect.forkScoped({ startImmediately: true })
    )
    yield* Effect.flatMap(queue.list, (entries) => onQueue(entries.map((entry) => entry.song)))

    return MusicVideos.of({
      get: (videoId) =>
        Effect.gen(function* () {
          const kept = yield* current(videoId)
          if (Option.isSome(kept)) {
            const result = kept.value.result
            if (result._tag === "None") return yield* new NoMusicVideo({ videoId, reason: result.reason })
            if (Option.isSome(yield* videos.file(result.video.musicVideoId))) return result.video
          }
          const failed = failures.get(videoId)
          if (
            failed !== undefined &&
            working !== videoId &&
            Date.now() - failed.at < Duration.toMillis(RETRY_FAILURE)
          ) {
            return yield* new NoMusicVideo({ videoId, reason: failed.message })
          }
          // Not looked at yet (or its video went): look, the queue's songs first.
          if (working !== videoId && !queued.some((song) => song.videoId === videoId) && !asked.includes(videoId)) {
            asked = [...asked, videoId]
            yield* signal
          }
          return yield* new MusicVideoNotReady({ videoId })
        })
    })
  })
)

/** The live worker, unless `KARAOKE_MUSIC_VIDEOS=off`. */
export const MusicVideosLayer = Layer.unwrap(
  Effect.map(Config.Boolean("KARAOKE_MUSIC_VIDEOS").pipe(Config.withDefault(true)), (enabled) =>
    enabled ? MusicVideosLive.pipe(Layer.provide(VideoMatcher.layer)) : MusicVideos.layerNone
  )
)
