// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import {
  Array as Arr,
  Cache,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Order,
  Path,
  pipe,
  Schema,
  Semaphore
} from "effect"

import { AudioSource, AudioUnavailableError, type ResolvedAudio } from "./audio.ts"
import { pump, responseLength, SongDownload } from "./songDownload.ts"

/*
 * Every song any player asks for is downloaded whole, once, into a disk
 * cache, and kept for good. Players can start on the first bytes while it
 * downloads; after that it plays straight from disk. Only with a size limit
 * set (`AUDIO_CACHE_MAX_BYTES`) are songs dropped, once the cache passes it:
 * songs played once or twice go before favorites, oldest first, and the
 * songs about to play never.
 */

/** Where a player reads a song from. */
export type SongSource =
  | { readonly _tag: "Stored"; readonly path: string; readonly size: number }
  | { readonly _tag: "Downloading"; readonly download: SongDownload }

export class AudioStore extends Context.Service<
  AudioStore,
  {
    /** The song for a player: on disk, or arriving now. Starts the download if needed. */
    readonly open: (videoId: string) => Effect.Effect<SongSource, AudioUnavailableError>
    /** Wait until the whole song is on disk, downloading it if needed, and return its path. */
    readonly ensure: (videoId: string) => Effect.Effect<string, AudioUnavailableError>
    readonly isStored: (videoId: string) => Effect.Effect<boolean>
    /** Count a play, so favorites stay cached longest. */
    readonly markPlayed: (videoId: string) => Effect.Effect<void>
    /**
     * The songs playing now and next in one person's queue (`owner`): never
     * evicted. Each call replaces that queue's songs.
     */
    readonly protect: (owner: string, videoIds: ReadonlyArray<string>) => Effect.Effect<void>
  }
>()("karaoke/AudioStore") {}

/** Evicting stops once the cache is this far under its limit. */
const EVICT_TO_FRACTION = 0.9
/** A song played this many times is a favorite. */
export const FAVORITE_PLAYS = 3
const START_CAPACITY = 64
/** Shares one starting download between requests that arrive together. */
const START_TTL = Duration.seconds(10)
const FAILURE_TTL = Duration.seconds(20)
const EXTENSION = ".m4a"
const INDEX_FILE = "plays.json"

// EVICTION

const SongUse = Schema.Struct({
  plays: Schema.Number,
  lastPlayedAt: Schema.Number
})
type SongUse = typeof SongUse.Type
const PlayIndex = Schema.Record(Schema.String, SongUse)
type PlayIndex = typeof PlayIndex.Type
const decodePlayIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(PlayIndex))

export interface CachedSong {
  readonly videoId: string
  readonly size: number
  /** When the file was written (or last played, for older caches). */
  readonly savedAt: number
}

/**
 * Which songs to delete so the cache fits: nothing protected, songs that
 * are not favorites first, and within each group the least recently used.
 */
export const songsToEvict = (
  songs: ReadonlyArray<CachedSong>,
  uses: Readonly<Record<string, SongUse>>,
  protectedIds: ReadonlySet<string>,
  maxBytes: number
): ReadonlyArray<CachedSong> => {
  const total = Arr.reduce(songs, 0, (sum, song) => sum + song.size)
  if (total <= maxBytes) return []
  const lastUsed = (song: CachedSong) => Math.max(song.savedAt, uses[song.videoId]?.lastPlayedAt ?? 0)
  const isFavorite = (song: CachedSong) => (uses[song.videoId]?.plays ?? 0) >= FAVORITE_PLAYS
  const candidates = Arr.sort(
    Arr.filter(songs, (song) => !protectedIds.has(song.videoId)),
    Order.combine(Order.mapInput(Order.Boolean, isFavorite), Order.mapInput(Order.Number, lastUsed))
  )
  const target = maxBytes * EVICT_TO_FRACTION
  let remaining = total
  return Arr.takeWhile(candidates, (song) => {
    if (remaining <= target) return false
    remaining -= song.size
    return true
  })
}

// DOWNLOADING

const startRequest = (videoId: string, audio: ResolvedAudio) =>
  Effect.tryPromise({
    try: async () => {
      const range = Option.match(audio.maybeSize, {
        onNone: () => "bytes=0-",
        onSome: (size) => `bytes=0-${size - 1}`
      })
      // No abort signal: the download outlives the request that started it.
      const response = await fetch(audio.url, {
        headers: { ...audio.headers, range, "accept-encoding": "identity" }
      })
      const size = responseLength(response.headers)
      if (!response.ok || response.body === null || size === undefined) {
        await response.body?.cancel()
        throw new Error(`YouTube answered ${response.status}`)
      }
      return { body: response.body, size }
    },
    catch: (cause) =>
      new AudioUnavailableError({
        videoId,
        message: cause instanceof Error ? cause.message : "Download failed"
      })
  })

export const AudioStoreLive = Layer.effect(AudioStore)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const audioSource = yield* AudioSource
    const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
    const directory = path.resolve(dataDir, "audio")
    const maxBytes = yield* Config.Number("AUDIO_CACHE_MAX_BYTES").pipe(
      // No limit unless one is set: a downloaded song is kept for good.
      Config.withDefault(Number.POSITIVE_INFINITY)
    )
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)

    const indexPath = path.join(directory, INDEX_FILE)
    const plays: Record<string, SongUse> = yield* fs.readFileString(indexPath).pipe(
      Effect.flatMap(decodePlayIndex),
      Effect.map((index) => ({ ...index })),
      Effect.orElseSucceed((): Record<string, SongUse> => ({}))
    )
    const indexLock = yield* Semaphore.make(1)
    let protectedIds: ReadonlySet<string> = new Set()
    const protectedByOwner = new Map<string, ReadonlyArray<string>>()
    const active = new Map<string, SongDownload>()
    const settling = new Map<string, Deferred.Deferred<boolean>>()

    const songPath = (videoId: string) => path.join(directory, videoId + EXTENSION)

    const storedSong = (videoId: string) =>
      fs.stat(songPath(videoId)).pipe(
        Effect.map(
          (info): SongSource => ({
            _tag: "Stored",
            path: songPath(videoId),
            size: Number(info.size)
          })
        ),
        Effect.option
      )

    const saveIndex = indexLock.withPermits(1)(
      Effect.suspend(() => {
        const temporary = `${indexPath}.part`
        const snapshot: PlayIndex = { ...plays }
        return fs
          .writeFileString(temporary, JSON.stringify(snapshot))
          .pipe(Effect.andThen(fs.rename(temporary, indexPath)))
      })
    )

    const evict = Effect.gen(function* () {
      if (maxBytes === Number.POSITIVE_INFINITY) return
      const names = yield* fs.readDirectory(directory)
      const songs = yield* Effect.forEach(
        Arr.filter(names, (name) => name.endsWith(EXTENSION)),
        (name) =>
          fs.stat(path.join(directory, name)).pipe(
            Effect.map(
              (info): CachedSong => ({
                videoId: name.slice(0, -EXTENSION.length),
                size: Number(info.size),
                savedAt: Option.match(info.mtime, {
                  onNone: () => 0,
                  onSome: (date) => date.getTime()
                })
              })
            ),
            Effect.option
          )
      ).pipe(Effect.map(Arr.getSomes))
      yield* Effect.forEach(
        songsToEvict(songs, plays, protectedIds, maxBytes),
        (song) => Effect.ignore(fs.remove(songPath(song.videoId))),
        { discard: true }
      )
    }).pipe(Effect.ignore)

    /** Write the finished download to disk, or forget it if it failed. */
    const settle = (videoId: string, download: SongDownload): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const isComplete = yield* Effect.promise(() => download.finished)
        let saved = false
        if (isComplete) {
          const temporary = `${songPath(videoId)}.part`
          saved = yield* pipe(
            fs.writeFile(temporary, download.buffer),
            Effect.andThen(fs.rename(temporary, songPath(videoId))),
            Effect.as(true),
            Effect.tapError((error) => Effect.logWarning("Saving a song failed", videoId, error.message)),
            Effect.orElseSucceed(() => false)
          )
        } else {
          yield* Effect.logWarning("A song download stopped early", videoId)
        }
        active.delete(videoId)
        yield* Cache.invalidate(starting, videoId)
        yield* evict
        return saved
      })

    const start = (videoId: string): Effect.Effect<SongDownload, AudioUnavailableError> =>
      Effect.gen(function* () {
        const audio = yield* audioSource.resolve(videoId)
        const { body, size } = yield* startRequest(videoId, audio).pipe(
          Effect.catch(() =>
            Effect.andThen(
              audioSource.invalidate(videoId),
              Effect.flatMap(audioSource.resolve(videoId), (fresh) => startRequest(videoId, fresh))
            )
          )
        )
        const download = new SongDownload(size)
        const settled = yield* Deferred.make<boolean>()
        active.set(videoId, download)
        settling.set(videoId, settled)
        void pump(body, download)
        yield* Effect.forkDetach(
          settle(videoId, download).pipe(
            Effect.tap((saved) => Deferred.succeed(settled, saved)),
            Effect.ensuring(Effect.sync(() => settling.delete(videoId)))
          )
        )
        return download
      }).pipe(
        // A player that hangs up must not strand a half-started download.
        Effect.uninterruptible,
        Effect.withSpan("AudioStore.start", { attributes: { videoId } })
      )

    const starting = yield* Cache.makeWith(start, {
      capacity: START_CAPACITY,
      timeToLive: Exit.match({
        onFailure: () => FAILURE_TTL,
        onSuccess: () => START_TTL
      })
    })

    const open = (videoId: string): Effect.Effect<SongSource, AudioUnavailableError> =>
      Effect.flatMap(storedSong(videoId), (maybeStored) => {
        if (Option.isSome(maybeStored)) return Effect.succeed(maybeStored.value)
        const maybeActive = active.get(videoId)
        return maybeActive === undefined
          ? Effect.map(Cache.get(starting, videoId), (download): SongSource => ({ _tag: "Downloading", download }))
          : Effect.succeed({ _tag: "Downloading", download: maybeActive })
      })

    const ensure = (videoId: string): Effect.Effect<string, AudioUnavailableError> =>
      Effect.flatMap(open(videoId), (source) => {
        if (source._tag === "Stored") return Effect.succeed(source.path)
        const done = settling.get(videoId)
        const wait = done !== undefined ? Deferred.await(done) : Effect.promise(() => source.download.finished)
        return Effect.flatMap(wait, (isSaved) =>
          isSaved
            ? Effect.succeed(songPath(videoId))
            : Effect.fail(
                new AudioUnavailableError({
                  videoId,
                  message: "The download stopped early"
                })
              )
        )
      })

    return AudioStore.of({
      open,
      ensure,
      isStored: (videoId) => Effect.map(storedSong(videoId), Option.isSome),
      markPlayed: (videoId) =>
        Effect.suspend(() => {
          plays[videoId] = {
            plays: (plays[videoId]?.plays ?? 0) + 1,
            lastPlayedAt: Date.now()
          }
          return saveIndex
        }).pipe(
          Effect.tapError((error) => Effect.logWarning("Saving play counts failed", error.message)),
          Effect.ignore
        ),
      protect: (owner, videoIds) =>
        Effect.sync(() => {
          protectedByOwner.set(owner, videoIds)
          protectedIds = new Set(Arr.flatten([...protectedByOwner.values()]))
        })
    })
  })
)
