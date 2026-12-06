// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import type { LyricLine, LyricsQuery, Song } from "@karaoke/api"
import { Array as Arr, Config, Context, Effect, flow, Layer, Option, Order, pipe, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { parseLrc } from "./lrc.ts"

/*
 * LRCLIB (https://lrclib.net) is a free, open lyrics database that needs no
 * account or key. It is open source and publishes its database, so it can be
 * hosted on our own servers later; `LRCLIB_URL` points at such a copy.
 *
 *   GET /api/get?track_name&artist_name&duration   one record, or 404
 *   GET /api/search?track_name&artist_name         up to 20 records
 */

/** LRCLIB asks every client to name itself. */
export const USER_AGENT = "karaoke (https://github.com/JedBorseth/karaoke)"

/**
 * A timed copy is only trusted when its length is this close to the song's:
 * a music video with a longer intro, or a radio edit, would sing out of sync.
 */
export const MAX_DURATION_GAP_SECONDS = 2

type Lines = ReadonlyArray<LyricLine>

export class LrclibError extends Schema.TaggedError<LrclibError>()("LrclibError", {
  message: Schema.String
}) {}

const LrclibRecord = Schema.Struct({
  trackName: Schema.String,
  artistName: Schema.String,
  duration: Schema.NullOr(Schema.Number),
  instrumental: Schema.optional(Schema.Boolean),
  syncedLyrics: Schema.NullOr(Schema.String)
})
export type LrclibRecord = typeof LrclibRecord.Type

const decodeRecord = Schema.decodeUnknownOption(LrclibRecord)
const decodeRecords = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))

// MATCHING

/**
 * Titles music services add to that the lyrics databases usually leave off:
 * "(feat. …)", "(Remastered 2011)", "- Radio Edit", "[Official Video]".
 */
const DECORATION =
  /\s*(?:[([](?:feat\.?|ft\.?|with|remaster(?:ed)?|\d{4} remaster|official|live|radio edit|explicit|clean|mono|stereo|version|bonus)[^)\]]*[)\]]|-\s*(?:remaster(?:ed)?|\d{4} remaster|radio edit|single version|mono|stereo).*$)/gi

export const plainTitle = (title: string): string => title.replace(DECORATION, "").trim()

/** The query for a catalog song, or none when it lacks a length or artist to match against. */
export const queryOf = (song: Song): Option.Option<LyricsQuery> => {
  if (song.durationSeconds === undefined || !Number.isFinite(song.durationSeconds) || song.durationSeconds <= 0) {
    return Option.none()
  }
  const title = song.title.trim()
  const artist = song.artists[0]?.name.trim() ?? ""
  if (title === "" || artist === "") {
    return Option.none()
  }
  return Option.some({ title, artist, durationSeconds: song.durationSeconds })
}

const durationGap = (record: LrclibRecord, query: LyricsQuery): number =>
  record.duration === null ? Infinity : Math.abs(record.duration - query.durationSeconds)

const byGap = (query: LyricsQuery) => Order.mapInput(Order.Number, (record: LrclibRecord) => durationGap(record, query))

/**
 * The best timed record: one that is not instrumental, has timed lyrics that
 * parse, and is as long as the song; the closest length wins.
 */
export const bestMatch = (records: ReadonlyArray<LrclibRecord>, query: LyricsQuery): Option.Option<Lines> =>
  pipe(
    records,
    Arr.filter((record) => record.instrumental !== true && durationGap(record, query) <= MAX_DURATION_GAP_SECONDS),
    Arr.sort(byGap(query)),
    Arr.findFirst((record) => Option.flatMap(Option.fromNullishOr(record.syncedLyrics), parseLrc))
  )

// REQUESTS

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const asLrclibError = (cause: unknown): LrclibError => new LrclibError({ message: errorMessage(cause) })

/** The JSON body, or none for a 404. */
const getJson = (client: HttpClient.HttpClient, url: URL): Effect.Effect<Option.Option<unknown>, LrclibError> =>
  client.execute(HttpClientRequest.get(url)).pipe(
    Effect.mapError(asLrclibError),
    Effect.flatMap((response) => {
      if (response.status === 404) {
        return Effect.ignore(response.text).pipe(Effect.as(Option.none<unknown>()))
      }
      if (response.status < 200 || response.status >= 300) {
        return Effect.ignore(response.text).pipe(
          Effect.andThen(Effect.fail(new LrclibError({ message: `LRCLIB answered ${response.status}` })))
        )
      }
      return response.json.pipe(Effect.map(Option.some), Effect.mapError(asLrclibError))
    })
  )

const urlOf = (baseUrl: string, path: string, params: Record<string, string>): URL => {
  const url = new URL(path, baseUrl)
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value)
  }
  return url
}

/**
 * Timed lines for a song: first the exact record LRCLIB keeps for this
 * title, artist, and length, then a search under the plain title.
 */
export const fetchTimedLines = (
  client: HttpClient.HttpClient,
  baseUrl: string,
  query: LyricsQuery
): Effect.Effect<Option.Option<Lines>, LrclibError> =>
  Effect.gen(function* () {
    const exact = yield* getJson(
      client,
      urlOf(baseUrl, "/api/get", {
        track_name: query.title,
        artist_name: query.artist,
        duration: String(Math.round(query.durationSeconds))
      })
    )
    const exactMatch = bestMatch(Option.toArray(Option.flatMap(exact, decodeRecord)), query)
    if (Option.isSome(exactMatch)) {
      return exactMatch
    }
    const found = yield* getJson(
      client,
      urlOf(baseUrl, "/api/search", {
        track_name: plainTitle(query.title) || query.title,
        artist_name: query.artist
      })
    )
    const records = pipe(
      Option.flatMap(found, decodeRecords),
      Option.getOrElse((): ReadonlyArray<unknown> => []),
      Arr.map((record) => decodeRecord(record)),
      Arr.getSomes
    )
    return bestMatch(records, query)
  })

export class Lrclib extends Context.Service<
  Lrclib,
  {
    /** Timed lines for a song, or none when LRCLIB has no copy that matches it. */
    readonly fetchTimedLines: (query: LyricsQuery) => Effect.Effect<Option.Option<Lines>, LrclibError>
  }
>()("karaoke/Lrclib") {
  /** Asks LRCLIB, or the copy at `LRCLIB_URL`, over the `HttpClient` in the context. */
  static readonly layer = Layer.effect(
    Lrclib,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(flow(HttpClientRequest.setHeader("user-agent", USER_AGENT), HttpClientRequest.acceptJson))
      )
      const baseUrl = yield* Config.String("LRCLIB_URL").pipe(Config.withDefault("https://lrclib.net"))
      return Lrclib.of({ fetchTimedLines: (query) => fetchTimedLines(client, baseUrl, query) })
    })
  )
}
