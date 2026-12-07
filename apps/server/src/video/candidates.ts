import type { ArtistCredit, Song } from "@karaoke/api"
import { Array as Arr, Option } from "effect"
import { cleanVideoTitle } from "../catalog/mapping.ts"

/*
 * Which of YouTube's videos for a song is its official music video: by the
 * song's artist, called what the song is called, about as long, and not a
 * lyric video, a live take, a cover or anything else that isn't the video.
 * Lining its sound up with the song's (`align.ts`) checks the rest.
 */

/** A video YouTube found for a song. */
export interface VideoCandidate {
  readonly videoId: string
  /** The title as YouTube has it: "Anti-Hero (Official Music Video)". */
  readonly title: string
  readonly artists: ReadonlyArray<ArtistCredit>
  readonly durationSeconds: number | undefined
}

/**
 * Words in a video's title that make it something other than the music
 * video, unless the song's own title has them ("Live Forever").
 */
const NOT_THE_VIDEO =
  /\b(lyrics?|lyric video|visuali[sz]er|audio|live|concert|tour|performance|cover|reaction|remix|karaoke|instrumental|acoustic|unplugged|slowed|sped up|8d|nightcore|teaser|trailer|behind the scenes|making of|dance practice|choreography|tutorial|lesson|fan[\s-]?made|fanmade|parody|reupload|full album|shorts?)\b/gi

/** Words that say a video is the music video: "(Official Music Video)", "[Video]", "(Official HD Video - 1983)". */
const VIDEO_WORDS = /\b(video|m\/?v)\b/i

const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu
const ACCENT = /\p{M}/gu
const REMASTER = /\s*[([][^)\]]*\bremaster(ed)?\b[^)\]]*[)\]]|\s+[-–—]\s+[^-–—]*\bremaster(ed)?\b.*$/gi
const FEATURING = /\s*[([]?\b(feat|ft|featuring)\b\.?[^)\]]*[)\]]?/gi

/** Lowercase letters and digits only, no accents: "Anti-Hero" -> "antihero". */
const compact = (text: string): string =>
  text.normalize("NFKD").replace(ACCENT, "").replace(NOT_LETTER_OR_DIGIT, "").toLowerCase()

/** A title as the song is known by, whatever the video calls it. */
export const comparableVideoTitle = (title: string, artists: ReadonlyArray<ArtistCredit>): string =>
  compact(cleanVideoTitle(title, artists).replace(REMASTER, "").replace(FEATURING, ""))

const sameArtist = (left: ArtistCredit, right: ArtistCredit): boolean =>
  (left.id !== undefined && right.id !== undefined && left.id === right.id) ||
  (compact(left.name) !== "" && compact(left.name) === compact(right.name))

/** Why a video isn't the song's music video; none when it may be. */
export const rejection = (song: Song, video: VideoCandidate): Option.Option<string> => {
  if (!Arr.some(video.artists, (artist) => Arr.some(song.artists, (other) => sameArtist(artist, other)))) {
    return Option.some("not by the song's artist")
  }
  const songWords = new Set(Array.from(song.title.matchAll(NOT_THE_VIDEO), (m) => (m[0] ?? "").toLowerCase()))
  const extra = Array.from(video.title.matchAll(NOT_THE_VIDEO), (m) => (m[0] ?? "").toLowerCase()).find(
    (word) => !songWords.has(word)
  )
  if (extra !== undefined) return Option.some(`a ${extra} video`)
  const songTitle = comparableVideoTitle(song.title, song.artists)
  if (songTitle === "" || comparableVideoTitle(video.title, song.artists) !== songTitle) {
    return Option.some("called something else")
  }
  const length = song.durationSeconds
  const videoLength = video.durationSeconds
  if (length !== undefined && videoLength !== undefined && (videoLength < length - 20 || videoLength > length + 150)) {
    return Option.some("too short or too long")
  }
  return Option.none()
}

/** The likeliest video to be the song's music video (`rankedCandidates`). */
export const pickMusicVideo = (song: Song, videos: ReadonlyArray<VideoCandidate>): Option.Option<VideoCandidate> =>
  Option.fromNullishOr(rankedCandidates(song, videos)[0])

/**
 * How likely a video is to be the music video, higher first: a title that
 * says it is one; a plain title; a plain title exactly as long as the song
 * (most likely the song's own sound over its cover). A title that says it's
 * only the sound ("(Official Audio)") is turned down (`rejection`).
 */
export const candidateRank = (song: Song, video: VideoCandidate): number => {
  if (VIDEO_WORDS.test(video.title)) return 3
  const length = song.durationSeconds
  const videoLength = video.durationSeconds
  const sameLength = length !== undefined && videoLength !== undefined && Math.abs(videoLength - length) <= 1
  return sameLength ? 1 : 2
}

/** The videos that may be the song's music video, the likeliest first (YouTube's order within a rank). */
export const rankedCandidates = (song: Song, videos: ReadonlyArray<VideoCandidate>): Array<VideoCandidate> =>
  videos
    .filter((video) => video.videoId !== song.videoId && Option.isNone(rejection(song, video)))
    .map((video, index) => ({ video, index, rank: candidateRank(song, video) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map(({ video }) => video)
