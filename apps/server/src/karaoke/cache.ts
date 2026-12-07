// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Array as Arr, Effect, type FileSystem, Option, Order, type Path, Schema } from "effect"

/*
 * Karaoke tracks on disk: a folder per song, `<videoId>/`, holding
 * `instrumental.m4a`, `vocals.m4a`, the vocals' pitch track (`pitch.json`),
 * and `track.json`, written last, so a folder is a track only once it has
 * it. The song's chart (`chart.json`) is added to a made track's folder. A track being made goes in `<videoId>.part/` and becomes `<videoId>/`
 * in one rename. The folders are kept under a size cap, the least recently
 * used dropped first (`track.json`'s modification time marks the last use),
 * and songs still in the queue are never dropped.
 */

/**
 * Changes when tracks come out differently, so old ones are made again.
 * 2: the vocals' letters (`letters.json`), for lining up the lyrics.
 */
export const KARAOKE_VERSION = 2

export const PARTS = ["instrumental", "vocals"] as const
export type KaraokePart = (typeof PARTS)[number]

const TRACK_FILE = "track.json"
const PART_SUFFIX = ".part"
/** Evicting stops once the cache is this share of its cap. */
const EVICT_TO_FRACTION = 0.9

const StoredTrack = Schema.Struct({
  version: Schema.Number,
  videoId: Schema.String,
  madeAt: Schema.Number,
  /** What separated it: `cpu` or `cuda:<n>`. */
  device: Schema.String
})
const StoredJson = Schema.fromJsonString(Schema.toCodecJson(StoredTrack))
const decodeStored = Schema.decodeUnknownOption(StoredJson)
const encodeStored = Schema.encodeSync(StoredJson)

/** `track.json`'s text for a track made at `madeAt`. */
export const trackText = (videoId: string, madeAt: number, device: string): string =>
  encodeStored({ version: KARAOKE_VERSION, videoId, madeAt, device })

/** Whether `text` is the `track.json` of a track of this version. */
export const isCurrentTrack = (text: string): boolean =>
  Option.match(decodeStored(text), {
    onNone: () => false,
    onSome: (stored) => stored.version === KARAOKE_VERSION
  })

/** A track on disk: its files' combined size, and when it was last used. */
export interface CachedTrack {
  readonly videoId: string
  readonly size: number
  readonly usedAt: number
}

/**
 * The tracks to delete to get under the cap: never a protected one (a song
 * in the queue), the least recently used first, until the cache is 90% of
 * the cap.
 */
export const tracksToEvict = (
  cached: ReadonlyArray<CachedTrack>,
  maxBytes: number,
  protectedIds: ReadonlySet<string>
): ReadonlyArray<CachedTrack> => {
  const total = Arr.reduce(cached, 0, (sum, track) => sum + track.size)
  if (total <= maxBytes) return []
  const candidates = Arr.sort(
    Arr.filter(cached, (track) => !protectedIds.has(track.videoId)),
    Order.mapInput(Order.Number, (track: CachedTrack) => track.usedAt)
  )
  const target = maxBytes * EVICT_TO_FRACTION
  let left = total
  return Arr.takeWhile(candidates, (track) => {
    if (left <= target) return false
    left -= track.size
    return true
  })
}

export interface TrackFile {
  readonly path: string
  readonly size: number
}

export interface KaraokeCache {
  readonly partFolder: (videoId: string) => string
  /** Whether the song's track is made, by this version. */
  readonly isReady: (videoId: string) => Effect.Effect<boolean>
  /** A made track's file, marking the track used. */
  readonly file: (videoId: string, part: KaraokePart) => Effect.Effect<Option.Option<TrackFile>>
  /** A text file in a made track's folder (`pitch.json`, `chart.json`), when the track and the file are there. */
  readonly readText: (videoId: string, name: string) => Effect.Effect<Option.Option<string>>
  /** Writes a text file into a made track's folder whole: written aside, then renamed in. */
  readonly writeText: (videoId: string, name: string, text: string) => Effect.Effect<void, string>
  /** Makes the track in the song's `.part` folder its track. */
  readonly keep: (videoId: string, madeAt: number, device: string) => Effect.Effect<void, string>
  /** Deletes the song's `.part` folder. */
  readonly dropPart: (videoId: string) => Effect.Effect<void>
  /** Deletes every `.part` folder: only a run that ended mid-track leaves one. */
  readonly dropStrays: Effect.Effect<void>
  /** Trims the cache under its cap, keeping `protectedIds`; answers the songs it dropped. */
  readonly evict: (protectedIds: ReadonlySet<string>) => Effect.Effect<ReadonlyArray<string>>
}

export const makeKaraokeCache = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  maxBytes: number
): KaraokeCache => {
  const folder = (videoId: string) => path.join(directory, videoId)
  const partFolder = (videoId: string) => path.join(directory, `${videoId}${PART_SUFFIX}`)
  const trackFile = (videoId: string) => path.join(folder(videoId), TRACK_FILE)

  const isReady = (videoId: string) =>
    fs.readFileString(trackFile(videoId)).pipe(
      Effect.map(isCurrentTrack),
      Effect.orElseSucceed(() => false)
    )

  const touch = (videoId: string) => Effect.ignore(fs.utimes(trackFile(videoId), new Date(), new Date()))

  const file = (videoId: string, part: KaraokePart) =>
    Effect.gen(function* () {
      if (!(yield* isReady(videoId))) return Option.none<TrackFile>()
      const filePath = path.join(folder(videoId), `${part}.m4a`)
      const maybeInfo = yield* Effect.option(fs.stat(filePath))
      if (Option.isNone(maybeInfo)) return Option.none<TrackFile>()
      yield* touch(videoId)
      return Option.some({ path: filePath, size: Number(maybeInfo.value.size) })
    })

  const readText = (videoId: string, name: string) =>
    Effect.gen(function* () {
      if (!(yield* isReady(videoId))) return Option.none<string>()
      return yield* Effect.option(fs.readFileString(path.join(folder(videoId), name)))
    })

  const writeText = (videoId: string, name: string, text: string) =>
    Effect.gen(function* () {
      const target = path.join(folder(videoId), name)
      const aside = `${target}${PART_SUFFIX}`
      yield* fs.writeFileString(aside, text)
      yield* fs.rename(aside, target)
    }).pipe(Effect.mapError((error) => error.message))

  const dropPart = (videoId: string) => Effect.ignore(fs.remove(partFolder(videoId), { recursive: true }))

  const sizeOf = (dir: string) =>
    Effect.gen(function* () {
      const names = yield* fs.readDirectory(dir)
      const sizes = yield* Effect.forEach(names, (name) =>
        fs.stat(path.join(dir, name)).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0)
        )
      )
      return Arr.reduce(sizes, 0, (sum, size) => sum + size)
    })

  const dropStrays = Effect.gen(function* () {
    const names = yield* fs.readDirectory(directory)
    yield* Effect.forEach(
      Arr.filter(names, (name) => name.endsWith(PART_SUFFIX)),
      (name) => Effect.ignore(fs.remove(path.join(directory, name), { recursive: true })),
      { discard: true }
    )
  }).pipe(Effect.ignore)

  const evict = (protectedIds: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const names = Arr.filter(yield* fs.readDirectory(directory), (name) => !name.endsWith(PART_SUFFIX))
      const tracks = yield* Effect.forEach(names, (videoId) =>
        Effect.gen(function* () {
          const info = yield* fs.stat(trackFile(videoId))
          const size = yield* sizeOf(folder(videoId))
          const track: CachedTrack = {
            videoId,
            size,
            usedAt: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() })
          }
          return track
        }).pipe(Effect.option)
      )
      const evicted = tracksToEvict(Arr.getSomes(tracks), maxBytes, protectedIds)
      yield* Effect.forEach(evicted, (track) => Effect.ignore(fs.remove(folder(track.videoId), { recursive: true })), {
        discard: true
      })
      return Arr.map(evicted, (track) => track.videoId)
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

  const keep = (videoId: string, madeAt: number, device: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(partFolder(videoId), TRACK_FILE), trackText(videoId, madeAt, device))
      yield* fs.remove(folder(videoId), { recursive: true, force: true })
      yield* fs.rename(partFolder(videoId), folder(videoId))
    }).pipe(Effect.mapError((error) => error.message))

  return { partFolder, isReady, file, readText, writeText, keep, dropPart, dropStrays, evict }
}
