// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { type AlbumCredit, type ArtistCredit, Song, SongId } from "@karaoke/api"
import { Array as Arr, Option, Order, pipe, Schema, String as Str } from "effect"
import { type Helpers, type Misc, YTNodes } from "youtubei.js"

// COLLECTIONS

/** Maps each item and keeps only the results that are present. */
export const filterSome = <A, B>(items: ReadonlyArray<A>, toMaybe: (item: A) => Option.Option<B>): Array<B> =>
  Arr.getSomes(Arr.map(items, toMaybe))

// TEXT

const SUBTITLE_SEPARATOR = " • "

type TextLike = { readonly toString: () => string }

const textToOption = (maybeText: TextLike | null | undefined) =>
  pipe(
    Option.fromNullishOr(maybeText),
    Option.map((text) => text.toString().trim()),
    Option.filter(Str.isNonEmpty)
  )

const nonEmptyString = (maybeValue: string | null | undefined) =>
  pipe(Option.fromNullishOr(maybeValue), Option.map(Str.trim), Option.filter(Str.isNonEmpty))

const subtitleSegments = (maybeSubtitle: TextLike | null | undefined): ReadonlyArray<string> =>
  Option.match(textToOption(maybeSubtitle), {
    onNone: () => [],
    onSome: (subtitle) => pipe(subtitle.split(SUBTITLE_SEPARATOR), Arr.map(Str.trim), Arr.filter(Str.isNonEmpty))
  })

const CLOCK = /^\d+(:\d{2}){1,2}$/

/** `3:57` -> `237`, `1:02:03` -> `3723`. */
export const secondsFromClock = (text: string): Option.Option<number> =>
  pipe(
    Option.liftPredicate(text, (value) => CLOCK.test(value)),
    Option.map((value) => Arr.reduce(value.split(":"), 0, (total, part) => total * 60 + Number(part)))
  )

// ENDPOINTS

const PageTypePayload = Schema.Struct({
  browseId: Schema.String,
  browseEndpointContextSupportedConfigs: Schema.Struct({
    browseEndpointContextMusicConfig: Schema.Struct({
      pageType: Schema.String
    })
  })
})

const decodePageTypePayload = Schema.decodeUnknownOption(PageTypePayload)

const WatchPayload = Schema.Struct({ videoId: Schema.String })

const decodeWatchPayload = Schema.decodeUnknownOption(WatchPayload)

const decodeSongId = Schema.decodeUnknownOption(SongId)

const ARTIST_PAGE = "MUSIC_PAGE_TYPE_ARTIST"
const ALBUM_PAGE = "MUSIC_PAGE_TYPE_ALBUM"

// ARTWORK

export interface Thumbnail {
  readonly url: string
  readonly width: number
  readonly height: number
}

const LARGE_ARTWORK_SIZE = 544

const RESIZABLE_GOOGLE_IMAGE = /=w\d+-h\d+/

const absoluteUrl = (url: string): string => (url.startsWith("//") ? `https:${url}` : url)

const toThumbnail = ({ url, width, height }: Misc.Thumbnail): Thumbnail => ({
  url: absoluteUrl(url),
  width,
  height
})

const largeVariant = (thumbnail: Thumbnail): Option.Option<Thumbnail> =>
  Option.liftPredicate(
    {
      url: thumbnail.url.replace(RESIZABLE_GOOGLE_IMAGE, `=w${LARGE_ARTWORK_SIZE}-h${LARGE_ARTWORK_SIZE}`),
      width: LARGE_ARTWORK_SIZE,
      height: LARGE_ARTWORK_SIZE
    },
    () => RESIZABLE_GOOGLE_IMAGE.test(thumbnail.url) && thumbnail.width < LARGE_ARTWORK_SIZE
  )

const byWidth = Order.mapInput(Order.Number, ({ width }: Thumbnail) => width)

/**
 * Converts YouTube's thumbnails to sorted variants, smallest first. Square
 * Google images can be served at any size, so a large variant is added when
 * the response only lists small ones.
 */
export const toArtwork = (
  maybeThumbnails: ReadonlyArray<Misc.Thumbnail> | null | undefined
): ReadonlyArray<Thumbnail> => {
  const thumbnails = Arr.map(maybeThumbnails ?? [], toThumbnail)
  const maybeLarge = pipe(Arr.sort(thumbnails, byWidth), Arr.last, Option.flatMap(largeVariant))
  return Arr.sort(Arr.appendAll(thumbnails, Arr.fromOption(maybeLarge)), byWidth)
}

/** Picks the largest artwork URL available from YouTube's thumbnails. */
export const toArtworkUrl = (maybeThumbnails: ReadonlyArray<Misc.Thumbnail> | null | undefined): string | undefined =>
  toArtwork(maybeThumbnails).at(-1)?.url

// ARTISTS

type RawArtistCredit = {
  readonly name: string
  readonly channel_id?: string | undefined
}

const makeArtistCredit = (name: string, id: Option.Option<string>): ArtistCredit =>
  Option.match(id, {
    onNone: () => ({ name }),
    onSome: (artistId) => ({ name, id: artistId })
  })

const toArtistCredit = ({ name, channel_id }: RawArtistCredit): ArtistCredit =>
  makeArtistCredit(name, nonEmptyString(channel_id))

const toArtistCredits = (
  maybeCredits: ReadonlyArray<RawArtistCredit> | null | undefined
): ReadonlyArray<ArtistCredit> => Arr.map(maybeCredits ?? [], toArtistCredit)

const listItemArtistCredits = (item: YTNodes.MusicResponsiveListItem): ReadonlyArray<ArtistCredit> =>
  Arr.match(toArtistCredits(item.artists), {
    onNonEmpty: (links) => links,
    onEmpty: () =>
      Arr.match(toArtistCredits(item.authors), {
        onNonEmpty: (links) => links,
        onEmpty: () => Arr.map(Arr.fromNullishOr(item.author), toArtistCredit)
      })
  })

/**
 * The credits of an "up next" song. youtubei.js only reads the artists that
 * link to an artist page; an artist without one (a self-released song, say)
 * is named only in the byline, so the byline stands in as one credit.
 */
const panelVideoArtistCredits = (video: YTNodes.PlaylistPanelVideo): ReadonlyArray<ArtistCredit> =>
  Arr.match(toArtistCredits(video.artists), {
    onNonEmpty: (links) => links,
    onEmpty: () =>
      Arr.map(Arr.fromOption(nonEmptyString(video.author?.trim())), (name) => ({
        name
      }))
  })

const subtitleArtistCredits = (subtitle: Misc.Text | null | undefined): ReadonlyArray<ArtistCredit> =>
  filterSome(subtitle?.runs ?? [], (run) =>
    pipe(
      decodePageTypePayload("endpoint" in run ? run.endpoint?.payload : undefined),
      Option.filter(
        (payload) =>
          payload.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig.pageType === ARTIST_PAGE
      ),
      Option.map(({ browseId }) => ({ name: run.text, id: browseId }))
    )
  )

// SONGS

const makeAlbumCredit = (name: string, id: Option.Option<string>): AlbumCredit =>
  Option.match(id, {
    onNone: () => ({ name }),
    onSome: (albumId) => ({ name, id: albumId })
  })

/**
 * The album a row links to in one of its columns. youtubei.js only reads
 * it from some layouts; an artist's top songs name it in their last column.
 */
const albumFromColumns = (item: YTNodes.MusicResponsiveListItem): Option.Option<AlbumCredit> =>
  pipe(
    item.flex_columns,
    Arr.flatMap((column) => column.title.runs ?? []),
    Arr.findFirst((run) =>
      pipe(
        decodePageTypePayload("endpoint" in run ? run.endpoint?.payload : undefined),
        Option.filter(
          (payload) =>
            payload.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig.pageType === ALBUM_PAGE
        ),
        Option.flatMap(({ browseId }) =>
          Option.map(nonEmptyString(run.text), (name) => makeAlbumCredit(name, nonEmptyString(browseId)))
        )
      )
    )
  )

const makeSong = (input: {
  readonly videoId: SongId
  readonly title: string
  readonly artists: ReadonlyArray<ArtistCredit>
  readonly album: Option.Option<AlbumCredit>
  readonly durationSeconds: Option.Option<number>
  readonly artworkUrl: string | undefined
}): Song =>
  new Song({
    videoId: input.videoId,
    title: input.title,
    artists: input.artists,
    ...(Option.isSome(input.album) ? { album: input.album.value } : {}),
    ...(Option.isSome(input.durationSeconds) ? { durationSeconds: input.durationSeconds.value } : {}),
    ...(input.artworkUrl !== undefined ? { artworkUrl: input.artworkUrl } : {})
  })

/** A song from a search result, tracklist, or top-songs row. */
export const songFromListItem = (item: YTNodes.MusicResponsiveListItem): Option.Option<Song> =>
  Option.all({
    videoId: Option.flatMap(nonEmptyString(item.id), decodeSongId),
    title: nonEmptyString(item.title)
  }).pipe(
    Option.map(({ videoId, title }) =>
      makeSong({
        videoId,
        title,
        artists: listItemArtistCredits(item),
        album: pipe(
          Option.fromNullishOr(item.album),
          Option.flatMap(({ id, name }) =>
            Option.map(nonEmptyString(name), (albumName) => makeAlbumCredit(albumName, nonEmptyString(id)))
          ),
          Option.orElse(() => albumFromColumns(item))
        ),
        durationSeconds: Option.fromNullishOr(item.duration?.seconds),
        artworkUrl: toArtworkUrl(item.thumbnail?.contents)
      })
    ),
    Option.map((song) => (Option.isSome(musicVideoIdOf(item)) ? withVideoTitle(song) : song))
  )

/** A song from an "up next" queue (used for videoId lookup). */
export const songFromPlaylistPanelVideo = (video: YTNodes.PlaylistPanelVideo): Option.Option<Song> =>
  Option.all({
    videoId: Option.flatMap(nonEmptyString(video.video_id), decodeSongId),
    title: textToOption(video.title)
  }).pipe(
    Option.map(({ videoId, title }) =>
      makeSong({
        videoId,
        title,
        artists: panelVideoArtistCredits(video),
        album: pipe(
          Option.fromNullishOr(video.album),
          Option.flatMap(({ id, name }) =>
            Option.map(nonEmptyString(name), (albumName) => makeAlbumCredit(albumName, nonEmptyString(id)))
          )
        ),
        durationSeconds: Option.liftPredicate(video.duration.seconds, (seconds) => seconds > 0),
        artworkUrl: toArtworkUrl(video.thumbnail)
      })
    ),
    Option.map((song) => (Option.isSome(musicVideoIdOf(video)) ? withVideoTitle(song) : song))
  )

// TOP SONG CARD

const SONG_LABEL = "Song"
const WATCH_LABELS: ReadonlyArray<string> = [SONG_LABEL, "Video"]
const COUNT = /\b(views|plays)$/
const UPLOADED_VIDEO = "MUSIC_VIDEO_TYPE_UGC"

const watchArtistCredits = (subtitle: Misc.Text | null | undefined): ReadonlyArray<ArtistCredit> =>
  Arr.match(subtitleArtistCredits(subtitle), {
    onNonEmpty: (links) => links,
    onEmpty: () =>
      pipe(
        subtitleSegments(subtitle),
        Arr.findFirst(
          (segment) =>
            !Arr.contains(WATCH_LABELS, segment) && !COUNT.test(segment) && Option.isNone(secondsFromClock(segment))
        ),
        Option.match({
          onNone: () => [],
          onSome: (name) => [{ name }]
        })
      )
  })

export type TopResultCard = Readonly<{
  title: Misc.Text
  subtitle: Misc.Text
  on_tap: YTNodes.NavigationEndpoint
  thumbnail: Readonly<{ contents: ReadonlyArray<Misc.Thumbnail> }> | null
}>

export type TopSongCard = Readonly<{
  song: Song
  isUpload: boolean
  isMusicVideo: boolean
}>

/**
 * Extracts a song from YouTube Music's top card shelf when the card points at
 * a watchable song or video. Artist, album, and playlist cards return None.
 */
export const topSongCardFrom = (card: TopResultCard): Option.Option<TopSongCard> => {
  const payload = (card.title.endpoint ?? card.on_tap).payload
  if (Option.isSome(decodePageTypePayload(payload))) {
    return Option.none()
  }
  return Option.all({
    title: textToOption(card.title),
    videoId: Option.flatMap(decodeWatchPayload(payload), ({ videoId }) => decodeSongId(videoId))
  }).pipe(
    Option.map(({ title, videoId }) => {
      const segments = subtitleSegments(card.subtitle)
      const isSongLabel = Option.contains(Arr.head(segments), SONG_LABEL)
      const song = makeSong({
        videoId,
        title,
        artists: watchArtistCredits(card.subtitle),
        album: Option.none(),
        durationSeconds: Arr.findFirst(Arr.reverse(segments), secondsFromClock),
        artworkUrl: toArtworkUrl(card.thumbnail?.contents)
      })
      const videoType = Option.map(
        decodeMusicVideoTypePayload(payload),
        (p) => p.watchEndpointMusicSupportedConfigs.watchEndpointMusicConfig.musicVideoType
      )
      const isUpload = Option.contains(videoType, UPLOADED_VIDEO)
      const isMusicVideo = !isSongLabel || Option.exists(videoType, (t) => Arr.contains(MUSIC_VIDEO_TYPES, t))
      return {
        song: isSongLabel ? song : withVideoTitle(song),
        isUpload,
        isMusicVideo
      }
    })
  )
}

/**
 * The card's song when it is suitable as a ranking anchor: not a user upload,
 * not a blocked version, and not an hours-long compilation unless asked for.
 */
export const topCardSong = (query: string, card: TopSongCard): Option.Option<Song> =>
  !card.isUpload && isSongForQuery(query)(card.song) ? Option.some(card.song) : Option.none()

// MUSIC VIDEOS

/**
 * The music video types YouTube Music gives a watch link: `ATV` is a song
 * (its album audio), `OMV` an official music video, and `UGC` a video anyone
 * uploaded.
 */
const MUSIC_VIDEO_TYPES: ReadonlyArray<string> = ["MUSIC_VIDEO_TYPE_OMV", "MUSIC_VIDEO_TYPE_UGC"]

const MusicVideoTypePayload = Schema.Struct({
  watchEndpointMusicSupportedConfigs: Schema.Struct({
    watchEndpointMusicConfig: Schema.Struct({
      musicVideoType: Schema.String
    })
  })
})

const decodeMusicVideoTypePayload = Schema.decodeUnknownOption(MusicVideoTypePayload)

const VIDEO_ITEM = "video"

/**
 * The id of a row or queue item that is a music video rather than a song.
 * None for songs and anything else.
 */
export const musicVideoIdOf = (node: Helpers.YTNode): Option.Option<string> => {
  if (node.is(YTNodes.MusicResponsiveListItem)) {
    const item = node.as(YTNodes.MusicResponsiveListItem)
    return item.item_type === VIDEO_ITEM ? nonEmptyString(item.id) : Option.none()
  }
  if (node.is(YTNodes.PlaylistPanelVideo)) {
    const video = node.as(YTNodes.PlaylistPanelVideo)
    return pipe(
      decodeMusicVideoTypePayload(video.endpoint.payload),
      Option.filter((payload) =>
        Arr.contains(
          MUSIC_VIDEO_TYPES,
          payload.watchEndpointMusicSupportedConfigs.watchEndpointMusicConfig.musicVideoType
        )
      ),
      Option.flatMap(() => nonEmptyString(video.video_id))
    )
  }
  return Option.none()
}

/** The ids of the music videos among `nodes`. */
export const musicVideoIds = (nodes: Iterable<Helpers.YTNode>): ReadonlySet<string> =>
  new Set(filterSome(Arr.fromIterable(nodes), musicVideoIdOf))

/** What finding a music video's song needs to know about the video. */
export type MusicVideo = Pick<Song, "videoId" | "title" | "artists">

/**
 * Words that name a kind of video, not a version of the song: "(Official
 * Video)", "[4K]", "[1080p]", "(HQ)". "(Full Album)" is not one: the title
 * keeps it, so a whole album uploaded as one video is still known as one.
 */
const VIDEO_WORDS = String.raw`\b(official|video|audio|lyrics?|visuali[sz]er|m\/?v|hd|hq|4k|\d{3,4}p)\b`

/**
 * A bracket that names a kind of video: "(Official Video)", "[4K]", or one
 * that YouTube cut short, "[Official Music ...", up to the next bracket.
 */
const VIDEO_BRACKET = new RegExp(
  String.raw`\s*(\([^()]*${VIDEO_WORDS}[^()]*\)|\[[^[\]()]*${VIDEO_WORDS}[^[\]()]*(\]|(?=\s*\(|$)))`,
  "gi"
)

/** Any bracket, closed or cut short: "(feat. X)", "[Official Music ...". */
const ANY_BRACKET = /\s*[([][^)\]]*([)\]]|$)/g

const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu

const TITLE_ARTIST_SEPARATOR = " - "

/** A title without "Artist - " in front, as a video's title often has. */
const titleWithoutArtist = (title: string, artists: ReadonlyArray<ArtistCredit>): string => {
  const separator = title.indexOf(TITLE_ARTIST_SEPARATOR)
  const prefix = title.slice(0, Math.max(0, separator)).toLowerCase()
  const isArtistPrefix = separator > 0 && Arr.some(artists, ({ name }) => prefix.includes(name.toLowerCase()))
  return isArtistPrefix ? title.slice(separator + TITLE_ARTIST_SEPARATOR.length) : title
}

/**
 * A title cut down to what tells songs apart: no "(Official Music Video)",
 * no "Artist - " in front, and no case or punctuation. "Taylor Swift -
 * Anti-Hero (Official Music Video)" and "Anti-Hero" both become "antihero".
 */
const comparableTitle = (title: string, artists: ReadonlyArray<ArtistCredit>): string =>
  titleWithoutArtist(title, artists).replace(VIDEO_BRACKET, "").replace(NOT_LETTER_OR_DIGIT, "").toLowerCase()

/**
 * The same artist: the same artist page, or the same name. A video and its
 * song can credit the same artist through different pages.
 */
const isSameArtist = (left: ArtistCredit, right: ArtistCredit): boolean =>
  (left.id !== undefined && right.id !== undefined && left.id === right.id) ||
  left.name.toLowerCase() === right.name.toLowerCase()

// VIDEO TITLES

/**
 * Words that make a bracket name a version of the song, which the title
 * keeps even when it also says "Official": "(Official Remix)", "(Live
 * Audio)", "(4K Remaster)", "(8D Audio)".
 */
const VERSION_WORDS =
  /\b(remix|mix|live|version|edit|acoustic|cover|remaster(ed)?|demo|session|instrumental|extended|slowed|sped|reverb|unplugged|stripped|karaoke|feat|ft|with|from|prod|8d|nightcore|tiktok)\b/i

/** A " | Official Music Video" tail. */
const VIDEO_PIPE_TAIL = new RegExp(String.raw`\s+\|\s+[^|]*${VIDEO_WORDS}[^|]*$`, "i")

/** A " - by Tobias Stretch" tail, naming who made the video. */
const BY_TAIL = /\s+[-–—|]\s+by\s+[^-–—|]+$/i

/** The dashes that set an artist apart from a title: "Pixies - Debaser". */
const DASH_SEPARATOR = /\s+[-–—]\s+/

/** What joins the artists in front of a title: "A & B", "A x B", "A ft. B". */
const ARTIST_JOINER = /\s*(?:,|&|\+|\/|\bx\b|\band\b|\bwith\b|\bfeat\.?|\bft\.?)\s*/i

/** Separators and spaces left hanging at either end of a title. */
const DANGLING_SEPARATORS = /^[\s\-–—|:·•]+|[\s\-–—|:·•]+$/g

const DOUBLED_SPACES = /\s{2,}/g

const ACCENT = /\p{M}/gu

/** Lowercase, no accents: "Beyoncé" -> "beyonce". */
const plainLetters = (text: string): string => text.normalize("NFKD").replace(ACCENT, "").toLowerCase()

/** Letters and digits only: "AC/DC" -> "acdc", "Daft Punk" -> "daftpunk". */
const compactName = (text: string): string => plainLetters(text).replace(NOT_LETTER_OR_DIGIT, "")

/** The words, padded with a space each side: " daft punk ". */
const paddedWords = (text: string): string => ` ${plainLetters(text).replace(NOT_LETTER_OR_DIGIT, " ").trim()} `

/**
 * Whether `text` names a credited artist: the whole text is one of their
 * names, or the artists it joins start with one ("Daft Punk ft. Pharrell").
 */
const namesCreditedArtist = (text: string, artists: ReadonlyArray<ArtistCredit>): boolean => {
  const names = Arr.filter(
    Arr.map(artists, ({ name }) => compactName(name)),
    Str.isNonEmpty
  )
  const firstName = compactName(text.split(ARTIST_JOINER)[0] ?? "")
  return Arr.contains(names, compactName(text)) || Arr.contains(names, firstName)
}

/** The title without a credited artist before or after a dash. */
const withoutArtistAround = (title: string, artists: ReadonlyArray<ArtistCredit>): string => {
  const [first = "", ...rest] = title.split(DASH_SEPARATOR)
  if (Arr.isArrayEmpty(rest)) {
    return title
  }
  if (namesCreditedArtist(first, artists)) {
    return title.slice(title.search(DASH_SEPARATOR)).replace(DASH_SEPARATOR, "")
  }
  const last = rest.at(-1) ?? ""
  if (namesCreditedArtist(last, artists)) {
    return title.slice(0, title.length - last.length).replace(/\s+[-–—]\s+$/, "")
  }
  return title
}

const withoutVideoBrackets = (title: string): string =>
  title.replace(VIDEO_BRACKET, (bracket) => (VERSION_WORDS.test(bracket) ? bracket : " "))

/**
 * A music video's title as a song's: "HOTEL UGLY - SHUT UP MY MOMS CALLING
 * (Official Music Video)" by Hotel Ugly becomes "SHUT UP MY MOMS CALLING".
 */
export const cleanVideoTitle = (title: string, artists: ReadonlyArray<ArtistCredit>): string => {
  const cleaned = pipe(
    title.replace(DOUBLED_SPACES, " ").trim(),
    withoutVideoBrackets,
    (text) => text.replace(VIDEO_PIPE_TAIL, ""),
    (text) => text.replace(BY_TAIL, ""),
    (text) => withoutArtistAround(text, artists),
    (text) => text.replace(DOUBLED_SPACES, " ").replace(DANGLING_SEPARATORS, "")
  )
  return Str.isNonEmpty(cleaned) ? cleaned : title.trim()
}

/** A music video as a song, with its title cleaned. */
export const withVideoTitle = (song: Song): Song =>
  new Song({
    ...song,
    title: cleanVideoTitle(song.title, song.artists)
  })

/**
 * The words to search songs for to find a music video's song: its first
 * artist and its title without brackets.
 */
export const audioTrackQuery = (video: MusicVideo): string => {
  const title = titleWithoutArtist(video.title, video.artists)
  const bare = title.replace(ANY_BRACKET, "").trim()
  const words = Str.isNonEmpty(bare) ? bare : title
  return Arr.match(video.artists, {
    onEmpty: () => words,
    onNonEmpty: ([first]) => `${first.name} ${words}`
  })
}

/** A remaster label: "(Digital Remaster)", "[2011 Remaster]", " - Remastered 2009". */
const REMASTER_LABEL = /\s*[([][^)\]]*\bremaster(ed)?\b[^)\]]*[)\]]|\s+[-–—]\s+[^-–—]*\bremaster(ed)?\b.*$/gi

/**
 * A title without its remaster label: a remaster is the same recording,
 * sung the same. A live remaster ("(Live / Remastered)") keeps its label: it
 * is another performance.
 */
const withoutRemaster = (title: string): string =>
  title.replace(REMASTER_LABEL, (label) => (/\blive\b/i.test(label) ? label : ""))

/**
 * The audio track of a song that YouTube Music found as its music video: the
 * song among `songs` (a song search for the same words) with the same title
 * by the same artist, or else the same title once remaster labels are left
 * out ("Bohemian Rhapsody (Digital Remaster)" is "Bohemian Rhapsody").
 */
export const audioTrackFor = (video: MusicVideo, songs: ReadonlyArray<Song>): Option.Option<Song> => {
  const hasLinkedArtist = Arr.some(video.artists, ({ id }) => id !== undefined)
  const bySameArtist = (song: Song) =>
    !hasLinkedArtist ||
    Arr.some(song.artists, (artist) => Arr.some(video.artists, (other) => isSameArtist(artist, other)))
  const withTitle = (titleOf: (song: MusicVideo) => string) => {
    const title = titleOf(video)
    return Arr.findFirst(songs, (song) => Str.isNonEmpty(title) && titleOf(song) === title && bySameArtist(song))
  }
  return pipe(
    Arr.findFirst(songs, (song) => song.videoId === video.videoId),
    Option.orElse(() => withTitle((song) => comparableTitle(song.title, song.artists))),
    Option.orElse(() => withTitle((song) => comparableTitle(withoutRemaster(song.title), song.artists)))
  )
}

// SEARCH RANKING & KARAOKE VERSION FILTER

/**
 * Whether a search names this artist: the whole search is their name
 * ("radiohead", "acdc" for AC/DC), or it starts or ends with their name
 * beside other words ("daft punk get lucky", "get lucky daft punk").
 */
export const searchNamesArtist = (query: string, artist: ArtistCredit): boolean => {
  const name = compactName(artist.name)
  if (Str.isEmpty(name)) {
    return false
  }
  const words = paddedWords(query)
  const nameWords = paddedWords(artist.name)
  return compactName(query) === name || words.startsWith(nameWords) || words.endsWith(nameWords)
}

/** 2 when `isWanted` picks a song's main artist, 1 another credit, else 0. */
const creditRank = (song: Song, isWanted: (artist: ArtistCredit) => boolean): number =>
  Arr.match(song.artists, {
    onEmpty: () => 0,
    onNonEmpty: ([first, ...others]) => (isWanted(first) ? 2 : Arr.some(others, isWanted) ? 1 : 0)
  })

/**
 * Words that mark another take or karaoke/backing upload rather than the
 * original song. Karaoke hard-drops these unless the search explicitly asks
 * for them, because the server derives its own backing track from the original.
 */
const VERSION_OF_SONG =
  /\b(remix(es|ed)?|rmx|covers?|karaoke|tribute|slowed|sped[\s-]?up|8d|nightcore|reverb|bass[\s-]?boosted|mashup|bootleg|instrumentals?|originally performed|in the style of|made famous|backing tracks?|minus[\s-]+one|playback|no vocals?|vocals? only|a[\s-]?capp?ella|piano version|lyrics)\b/i

/**
 * A bracket that names a version: "(Metal Version)", "(Jive 43BPM)", "(Afro
 * House)". Only another artist's version counts: the artist's own "(Taylor's
 * Version)" or "(Single Version)" is the song.
 */
const VERSION_BRACKET = /[([][^)\]]*\b(version|edition|bpm|vocal|house)\b[^)\]]*[)\]]/i

const OWN_VERSION_BRACKET = /[([][^)\]]*\b(taylor['’]s|single)\s+version\b[^)\]]*[)\]]/i

const isOtherVersionBracket = (title: string): boolean =>
  VERSION_BRACKET.test(title) && !OWN_VERSION_BRACKET.test(title)

/** Words that ask for a version: "blinding lights metal version". */
const ASKS_FOR_VERSION = /\b(version|edition|bpm|vocal|house|live|acoustic|piano|metal|lo-?fi)\b/i

/** Whether a song is a remix, cover, karaoke, backing track, or edit of a song. */
export const isVersion = (song: Song): boolean =>
  VERSION_OF_SONG.test(song.title) || (song.album !== undefined && VERSION_OF_SONG.test(song.album.name))

/**
 * Two songs made one: "Bohemian Rhapsody x Walk It Talk It", "Did you hear
 * that? Zelda x", "Song A vs Song B", a mashup or a medley. The joining "x"
 * is lowercase, so "Malcolm X" is a song.
 */
const MASHUP_JOINER = /\s[x×](\s|$)/

const MASHUP_WORDS = /\s(vs\.?|versus)\s|\b(mash-?ups?|medley)\b/i

/**
 * Whether a title is two songs made one. Brackets are left out, so "(feat.
 * A x B)" is no mashup.
 */
const isMashupTitle = (title: string): boolean => {
  const bare = title.replace(ANY_BRACKET, "")
  return MASHUP_JOINER.test(bare) || MASHUP_WORDS.test(bare)
}

/** Whether the query explicitly asks for a remix, cover, karaoke, or alternate version. */
export const asksForVersion = (query: string): boolean =>
  VERSION_OF_SONG.test(query) || ASKS_FOR_VERSION.test(query) || MASHUP_WORDS.test(query) || /\sx\s/i.test(query)

/** The song YouTube Music picked as its top result, with its artist's hits. */
export type TopSong = Readonly<{
  song: Song
  artistSongs: ReadonlyArray<Song>
}>

/** Where a title's own name ends: " | Emotional Deep", " - Slowed". */
const TITLE_TAIL = /\s[|–—-]\s.*$/

/**
 * A title without brackets or a tail after a separator, for telling covers
 * of a song apart: "Blinding Lights | Emotional Deep" and "Blinding Lights
 * (Afro House)" are both "blindinglights".
 */
const bareTitle = (title: string): string => compactName(title.replace(ANY_BRACKET, "").replace(TITLE_TAIL, ""))

/** The same song: the same video, or the same title by the same artist. */
const isSameSong = (left: Song, right: Song): boolean =>
  left.videoId === right.videoId ||
  (comparableTitle(left.title, left.artists) === comparableTitle(right.title, right.artists) &&
    Arr.some(left.artists, (artist) => Arr.some(right.artists, (other) => isSameArtist(artist, other))))

type Candidate = Readonly<{ song: Song; isArtistHit: boolean }>

/**
 * How high a song goes in a search, highest first. The songs by the artist
 * searched for or of the top result come first, then their hits, then songs
 * they are featured on, then other songs. Other artists' songs with the top
 * result's title or version brackets go last, and mashups after even those.
 */
const searchRank = (query: string, maybeTop: Option.Option<TopSong>, { song, isArtistHit }: Candidate): number => {
  const rank = Math.max(
    creditRank(song, (artist) => searchNamesArtist(query, artist)),
    Option.match(maybeTop, {
      onNone: () => 0,
      onSome: (top) => creditRank(song, (artist) => Arr.some(top.song.artists, (other) => isSameArtist(artist, other)))
    })
  )
  const isCoverOfTop =
    rank === 0 && Option.exists(maybeTop, (top) => bareTitle(top.song.title) === bareTitle(song.title))
  const isUnasked = !asksForVersion(query)
  if (isUnasked && rank === 0 && isMashupTitle(song.title)) {
    return -1
  }
  if (isUnasked && (isVersion(song) || (rank === 0 && isOtherVersionBracket(song.title)) || isCoverOfTop)) {
    return rank
  }
  if (isArtistHit) {
    return 15
  }
  return rank === 2 ? 20 : 10 + rank
}

// SEARCH FILTERS

/** A track longer than this is a compilation or a whole album, not a song. */
export const LONGEST_SONG_SECONDS = 15 * 60

/**
 * Words in a title that mark an upload of many songs as one: "(Full
 * Album)", "3 Hours of Chill Lofi", "(1 Hour)", "Non-Stop Mix".
 */
const MANY_SONGS =
  /\b(full[\s-]+(album|ep|mixtape|lp)|complete album|compilation|\d+\s*(hours?|hrs?)|(an?|one)\s+hours?|non-?stop|megamix|continuous mix)\b/i

/** Words that ask for long uploads: "gybe full album", "lofi 1 hour". */
const ASKS_FOR_LONG = /\b(full|album|lp|hours?|hrs?|compilation|mix|megamix|non-?stop|continuous|set|medley)\b/i

/** Whether the search has a track's whole title in it: "dopesmoker sleep". */
const queryNamesTitle = (query: string, title: string): boolean => {
  const words = paddedWords(title.replace(ANY_BRACKET, ""))
  return words.trim().length >= 4 && paddedWords(query).includes(words)
}

/** Whether a track is a compilation or a whole album rather than a song. */
export const isManySongs = (song: Song): boolean =>
  MANY_SONGS.test(song.title) || (song.durationSeconds !== undefined && song.durationSeconds > LONGEST_SONG_SECONDS)

/**
 * Whether a karaoke search keeps a song:
 * - Hard-drops remixes, covers, karaoke, backing tracks, lyrics, etc. unless
 *   the query asks for a version.
 * - Drops hours-long uploads and whole albums as one track unless asked for
 *   or named by title.
 */
export const isSongForQuery =
  (query: string) =>
  (song: Song): boolean => {
    if (isVersion(song) && !asksForVersion(query)) {
      return false
    }
    return !isManySongs(song) || ASKS_FOR_LONG.test(query) || queryNamesTitle(query, song.title)
  }

// SUGGESTIONS

/** The most suggestions shown under the search box. */
export const MAX_SEARCH_SUGGESTIONS = 8

/**
 * What YouTube Music suggests searching for, from its suggestions: the
 * words, each once. Its rows of songs and artists are left out.
 */
export const suggestionsFrom = (nodes: ReadonlyArray<Helpers.YTNode>): ReadonlyArray<string> =>
  pipe(
    filterSome(nodes, (node) =>
      node.is(YTNodes.SearchSuggestion) ? textToOption(node.as(YTNodes.SearchSuggestion).suggestion) : Option.none()
    ),
    Arr.dedupeWith((left, right) => left.toLowerCase() === right.toLowerCase()),
    Arr.take(MAX_SEARCH_SUGGESTIONS)
  )

/**
 * Filters and ranks song search results for karaoke:
 * - Hard-drops versions (karaoke, backing tracks, covers, remixes, etc.)
 *   and full-album uploads unless the query explicitly asks for them.
 * - Keeps the artist's own "(Taylor's Version)" / "(Single Version)".
 * - Ranks the searched/top artist first, then their hits, then features,
 *   then other songs, demoting other artists' covers and mashups.
 */
export const rankSongsForQuery = (
  query: string,
  songs: ReadonlyArray<Song>,
  maybeTop: Option.Option<TopSong> = Option.none()
): ReadonlyArray<Song> => {
  const hits = Option.match(maybeTop, {
    onNone: (): ReadonlyArray<Song> => [],
    onSome: ({ song: top, artistSongs }) =>
      Arr.filter(artistSongs, (hit) => !Arr.some([top, ...songs], (song) => isSameSong(song, hit)))
  })
  const isWanted = isSongForQuery(query)
  const candidates: ReadonlyArray<Candidate> = [
    ...Arr.map(Arr.filter(songs, isWanted), (song) => ({
      song,
      isArtistHit: false
    })),
    ...Arr.map(Arr.filter(hits, isWanted), (song) => ({
      song,
      isArtistHit: true
    }))
  ]
  return Arr.map(
    Arr.sort(
      candidates,
      Order.mapInput(Order.flip(Order.Number), (candidate: Candidate) => searchRank(query, maybeTop, candidate))
    ),
    ({ song }) => song
  )
}
