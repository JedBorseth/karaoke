// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { CatalogUnavailable, SongId, SongNotFound } from "./Song.ts"

/** One word of a timed line, for songs timed word by word. */
export const LyricWord = Schema.Struct({
  startSeconds: Schema.Number,
  text: Schema.String
})
export type LyricWord = typeof LyricWord.Type

/**
 * One line of timed lyrics, sung from `startSeconds` until the next line
 * starts. An empty `text` marks an instrumental break. `words` is empty
 * unless the lyrics are timed word by word; each word keeps its own spacing.
 */
export const LyricLine = Schema.Struct({
  startSeconds: Schema.Number,
  text: Schema.String,
  words: Schema.Array(LyricWord)
})
export type LyricLine = typeof LyricLine.Type

/**
 * A song's timed lyrics: the lines with their times, the same words as plain
 * text (breaks left out), and the service that provided them.
 */
export const Lyrics = Schema.Struct({
  text: Schema.String,
  source: Schema.String,
  lines: Schema.Array(LyricLine)
})
export type Lyrics = typeof Lyrics.Type

/** What identifies a song when asking for its lyrics. */
export const LyricsQuery = Schema.Struct({
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  /** How long the audio is, in seconds. Only a timed copy within a few seconds of it is trusted. */
  durationSeconds: Schema.Finite.check(Schema.isGreaterThan(0))
})
export type LyricsQuery = typeof LyricsQuery.Type

/** No timed lyrics match this song closely enough. */
export class LyricsNotFound extends Schema.TaggedError<LyricsNotFound>()(
  "LyricsNotFound",
  { title: Schema.String, artist: Schema.String },
  { httpApiStatus: 404 }
) {}

export class LyricsApi extends HttpApiGroup.make("lyrics")
  .add(
    HttpApiEndpoint.get("lookup", "/", {
      query: LyricsQuery,
      success: Lyrics,
      error: LyricsNotFound
    }),
    HttpApiEndpoint.get("getByVideoId", "/:videoId", {
      params: { videoId: SongId },
      success: Lyrics,
      error: [LyricsNotFound, SongNotFound, CatalogUnavailable]
    })
  )
  .prefix("/lyrics")
  .annotateMerge(OpenApi.annotations({ title: "Lyrics", description: "Time-synced lyrics, looked up on LRCLIB" })) {}
