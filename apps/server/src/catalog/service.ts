// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { CatalogUnavailable, type Song, type SongId, SongNotFound } from "@karaoke/api"
import { Array as Arr, Cache, Context, Duration, Effect, Exit, Fiber, Layer, Option, pipe, Semaphore } from "effect"
import { type Helpers, Innertube, Log, YTNodes } from "youtubei.js"
import {
  audioTrackFor,
  audioTrackQuery,
  filterSome,
  isSongForQuery,
  MAX_SEARCH_SUGGESTIONS,
  type MusicVideo,
  musicVideoIdOf,
  musicVideoIds,
  rankSongsForQuery,
  songFromListItem,
  songFromPlaylistPanelVideo,
  suggestionsFrom,
  type TopSong,
  topCardSong,
  topSongCardFrom
} from "./mapping.ts"
import { SEED_SONGS } from "./seed.ts"
import { rememberSwap } from "./swaps.ts"

/**
 * Messages youtubei.js throws when an id points at nothing. YouTube does not
 * return a status code for these, so the message is the only signal.
 */
const NOT_FOUND_MESSAGES: ReadonlyArray<string> = [
  "No contents found in the response",
  "Music queue was empty",
  "This video is unavailable",
  "Invalid video id",
  "Invalid album id",
  "Invalid artist id"
]

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

export const isNotFound = (cause: unknown): boolean =>
  Arr.some(NOT_FOUND_MESSAGES, (message) => errorMessage(cause).includes(message))

const callYouTube = <A>(request: () => Promise<A>) =>
  Effect.tryPromise({
    try: request,
    catch: (cause) => new CatalogUnavailable({ message: errorMessage(cause) })
  })

const lookUp = <A>(id: SongId, request: () => Promise<A>) =>
  Effect.tryPromise({
    try: request,
    catch: (cause) =>
      isNotFound(cause) ? new SongNotFound({ id }) : new CatalogUnavailable({ message: errorMessage(cause) })
  })

const orNotFound =
  (id: SongId) =>
  <A>(maybeValue: Option.Option<A>) =>
    Option.match(maybeValue, {
      onNone: () => Effect.fail(new SongNotFound({ id })),
      onSome: Effect.succeed
    })

/** Song searches are cached for 1 minute; failures are never cached. */
const SONG_SEARCH_TTL = Duration.minutes(1)
const SONG_SEARCH_CAPACITY = 64

/** Type-ahead suggestions change slowly and are cached for 30 minutes. */
const SUGGESTIONS_TTL = Duration.minutes(30)
const SUGGESTIONS_CAPACITY = 1024

/** Music-video -> audio-track mappings rarely change. */
const AUDIO_TRACK_TTL = Duration.days(1)
const AUDIO_TRACK_CAPACITY = 4096
const AUDIO_TRACK_CONCURRENCY = 8
const AUDIO_TRACK_WAIT = Duration.seconds(4)
/** Queueing a song waits longer for its audio track: a music video sings out of sync with lyrics timed to the album. */
const SONG_TO_SING_WAIT = Duration.seconds(10)

/** Song metadata lookups by videoId are cached for 1 hour. */
const SONG_BY_ID_TTL = Duration.hours(1)
const SONG_BY_ID_CAPACITY = 512

/** A song looked up by id, and whether the id is a music video rather than the song's audio track. */
type SongById = Readonly<{ song: Song; isMusicVideo: boolean }>

export interface CatalogShape {
  readonly search: (query: string | undefined) => Effect.Effect<ReadonlyArray<Song>, CatalogUnavailable>
  readonly suggestions: (query: string) => Effect.Effect<ReadonlyArray<string>, CatalogUnavailable>
  readonly getById: (id: SongId) => Effect.Effect<Song, SongNotFound | CatalogUnavailable>
  /**
   * The song to queue for an id: when the id is a music video, its audio
   * track (the album audio, which timed lyrics fit), if one is found;
   * otherwise the song itself.
   */
  readonly songToSing: (id: SongId) => Effect.Effect<Song, SongNotFound | CatalogUnavailable>
}

/** The track, after noting the music video it stands in for (`swaps.ts`). */
const remember = (track: Song, video: MusicVideo): Song => {
  rememberSwap(track.videoId, { videoId: video.videoId, title: video.title })
  return track
}

const makeYouTube = Effect.gen(function* () {
  yield* Effect.sync(() => Log.setLevel(Log.Level.ERROR))
  const innertube = yield* callYouTube(() => Innertube.create({ retrieve_player: false, lang: "en" }))
  const music = innertube.music

  const searchSongShelf = (query: string) =>
    callYouTube(() => music.search(query, { type: "song" })).pipe(
      Effect.map((search) =>
        pipe(
          Option.fromNullishOr(search.contents?.firstOfType(YTNodes.MusicShelf)),
          Option.match({
            onNone: () => [],
            onSome: (shelf) => shelf.contents
          })
        )
      )
    )

  const searchCacheOptions = {
    capacity: SONG_SEARCH_CAPACITY,
    timeToLive: Exit.match({
      onFailure: () => Duration.zero,
      onSuccess: () => SONG_SEARCH_TTL
    })
  }

  const audioTrackSearches = yield* Semaphore.make(AUDIO_TRACK_CONCURRENCY)

  const audioTracks = yield* Cache.makeWith(
    (video: MusicVideo) =>
      Effect.map(searchSongShelf(audioTrackQuery(video)), (items) =>
        audioTrackFor(video, filterSome(items, songFromListItem))
      ).pipe(audioTrackSearches.withPermits(1)),
    {
      capacity: AUDIO_TRACK_CAPACITY,
      timeToLive: Exit.match({
        onFailure: () => Duration.zero,
        onSuccess: () => AUDIO_TRACK_TTL
      })
    }
  )

  const audioTrackOf = (song: MusicVideo): Effect.Effect<Option.Option<Song>> =>
    Cache.get(audioTracks, {
      videoId: song.videoId,
      title: song.title,
      artists: song.artists
    }).pipe(
      Effect.orElseSucceed(() => Option.none<Song>()),
      Effect.tap((found) => Effect.sync(() => Option.map(found, (track) => remember(track, song))))
    )

  /**
   * Starts looking up a music video's audio track, and answers a wait of at
   * most `wait` for it: the track, or the video when it isn't found in time.
   * The lookup is not cut short, so the cache keeps what it finds.
   */
  const audioTrackWithin = (song: Song, wait: Duration.Input): Effect.Effect<Effect.Effect<Song>> =>
    Effect.map(Effect.forkDetach(audioTrackOf(song)), (lookup) =>
      Fiber.join(lookup).pipe(
        Effect.timeoutOption(wait),
        Effect.map((maybeFound) => Option.getOrElse(Option.flatten(maybeFound), () => song))
      )
    )

  /**
   * Swaps music videos for their official audio track (ATV) when found within
   * `AUDIO_TRACK_WAIT`, avoiding video intros/outros that desync karaoke lyrics.
   */
  const preferAudioTracks = (
    songs: ReadonlyArray<Song>,
    videoIds: ReadonlySet<string>
  ): Effect.Effect<ReadonlyArray<Song>> => {
    if (videoIds.size === 0) return Effect.succeed(songs)
    return Effect.forEach(songs, (song) =>
      videoIds.has(song.videoId) ? audioTrackWithin(song, AUDIO_TRACK_WAIT) : Effect.succeed(Effect.succeed(song))
    ).pipe(
      Effect.flatMap((waits) => Effect.all(waits, { concurrency: "unbounded" })),
      Effect.map((resolved) => Arr.dedupeWith(resolved, (left, right) => left.videoId === right.videoId))
    )
  }

  /** Song shelf search in YouTube's order, with music videos swapped to audio tracks. */
  const songShelves = yield* Cache.makeWith(
    (query: string) =>
      searchSongShelf(query).pipe(
        Effect.flatMap((items) => preferAudioTracks(filterSome(items, songFromListItem), musicVideoIds(items)))
      ),
    searchCacheOptions
  )

  /** Unfiltered search for extracting YouTube Music's top song card. */
  const searches = yield* Cache.makeWith((query: string) => callYouTube(() => music.search(query)), searchCacheOptions)

  const topCardOf = (query: string) =>
    Cache.get(searches, query).pipe(
      Effect.map((search) =>
        Option.flatMap(Option.fromNullishOr(search.contents?.firstOfType(YTNodes.MusicCardShelf)), topSongCardFrom)
      ),
      Effect.orElseSucceed(() => Option.none())
    )

  const songSearches = yield* Cache.makeWith(
    (query: string) =>
      Effect.map(
        Effect.all([Cache.get(songShelves, query), topCardOf(query)], { concurrency: "unbounded" }),
        ([shelfSongs, maybeCard]) => {
          const maybeTop: Option.Option<TopSong> = Option.flatMap(maybeCard, (card) =>
            Option.map(topCardSong(query, card), (song) => ({
              song: card.isMusicVideo
                ? Option.getOrElse(
                    Option.map(audioTrackFor(song, shelfSongs), (track) => remember(track, song)),
                    () => song
                  )
                : song,
              artistSongs: [] as ReadonlyArray<Song>
            }))
          )
          return rankSongsForQuery(query, shelfSongs, maybeTop)
        }
      ),
    searchCacheOptions
  )

  const suggestionCache = yield* Cache.makeWith(
    (query: string) =>
      Effect.map(
        callYouTube(() => music.getSearchSuggestions(query)),
        (sections) => suggestionsFrom(Arr.flatMap(sections, (section) => Arr.fromIterable(section.contents)))
      ),
    {
      capacity: SUGGESTIONS_CAPACITY,
      timeToLive: Exit.match({
        onFailure: () => Duration.zero,
        onSuccess: () => SUGGESTIONS_TTL
      })
    }
  )

  /** The songs of an "up next" queue, each with whether it is a music video. */
  const queueSongs = (contents: ReadonlyArray<Helpers.YTNode>): ReadonlyArray<SongById> =>
    filterSome(contents, (item) =>
      item.is(YTNodes.PlaylistPanelVideo)
        ? Option.map(songFromPlaylistPanelVideo(item.as(YTNodes.PlaylistPanelVideo)), (song) => ({
            song,
            isMusicVideo: Option.isSome(musicVideoIdOf(item))
          }))
        : Option.none()
    )

  const songsById = yield* Cache.makeWith(
    (id: SongId) =>
      lookUp(id, () => music.getUpNext(id)).pipe(
        Effect.map((queue) => Arr.findFirst(queueSongs(queue.contents), ({ song }) => song.videoId === id)),
        Effect.flatMap(orNotFound(id))
      ),
    {
      capacity: SONG_BY_ID_CAPACITY,
      timeToLive: Exit.match({
        onFailure: () => Duration.zero,
        onSuccess: () => SONG_BY_ID_TTL
      })
    }
  )

  const search = Effect.fn("Catalog.search")(function* (query: string | undefined) {
    const trimmed = query?.trim() ?? ""
    if (trimmed === "") return SEED_SONGS
    return yield* Cache.get(songSearches, trimmed)
  })

  const suggestions = Effect.fn("Catalog.suggestions")(function* (query: string) {
    const typed = query.trim().toLowerCase()
    return typed === "" ? [] : yield* Cache.get(suggestionCache, typed)
  })

  const getById = Effect.fn("Catalog.getById")(function* (id: SongId) {
    return (yield* Cache.get(songsById, id)).song
  })

  const songToSing = Effect.fn("Catalog.songToSing")(function* (id: SongId) {
    const { song, isMusicVideo } = yield* Cache.get(songsById, id)
    return isMusicVideo ? yield* Effect.flatten(audioTrackWithin(song, SONG_TO_SING_WAIT)) : song
  })

  return Catalog.of({ search, suggestions, getById, songToSing })
})

const matchesMemoryQuery = (song: Song, query: string): boolean => {
  const haystack = [song.title, ...song.artists.map((artist) => artist.name), song.album?.name ?? ""]
    .join(" ")
    .toLowerCase()
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0)
  return words.every((word) => haystack.includes(word))
}

const memorySuggestions = (songs: ReadonlyArray<Song>, query: string): ReadonlyArray<string> => {
  const typed = query.trim().toLowerCase()
  if (typed === "") return []
  return pipe(
    songs,
    Arr.filter(isSongForQuery(typed)),
    Arr.flatMap((song) => [song.title, ...song.artists.map((artist) => artist.name)]),
    Arr.filter((text) => text.toLowerCase().includes(typed)),
    Arr.dedupeWith((left, right) => left.toLowerCase() === right.toLowerCase()),
    Arr.take(MAX_SEARCH_SUGGESTIONS)
  )
}

export class Catalog extends Context.Service<Catalog, CatalogShape>()("karaoke/Catalog") {
  /** Live YouTube Music catalog backed by youtubei.js and Effect Caches. */
  static readonly layerYouTube = Layer.effect(Catalog, makeYouTube)

  /** In-memory catalog for tests and offline smoke checks (`KARAOKE_CATALOG=memory`). */
  static readonly makeMemoryLayer = (initialSongs: ReadonlyArray<Song> = SEED_SONGS) =>
    Layer.sync(Catalog, () => {
      const byId = new Map<SongId, Song>(initialSongs.map((song) => [song.videoId, song]))
      const all = Arr.fromIterable(byId.values())

      const getById = Effect.fn("Catalog.memory.getById")(function* (id: SongId) {
        const song = byId.get(id)
        if (song === undefined) return yield* new SongNotFound({ id })
        return song
      })

      return Catalog.of({
        search: (query) =>
          Effect.sync(() => {
            const trimmed = query?.trim() ?? ""
            if (trimmed === "") return all
            const matched = Arr.filter(all, (song) => matchesMemoryQuery(song, trimmed))
            return rankSongsForQuery(trimmed, matched)
          }),
        suggestions: (query) => Effect.sync(() => memorySuggestions(all, query)),
        getById,
        // The seed songs are audio tracks already.
        songToSing: getById
      })
    })

  static readonly layerMemory = Catalog.makeMemoryLayer(SEED_SONGS)
}
