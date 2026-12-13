// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import type { LyricLine, LyricsQuery, Song } from "@karaoke/api"
import { Array as Arr, Config, Context, Effect, flow, Layer, Option, Order, pipe, Schema, String as Str } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { cleanVideoTitle } from "../catalog/mapping.ts"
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
 * Changes when lookups start finding lyrics they missed before, so a miss
 * kept under an older matcher is asked again (see `TimedLyrics`).
 */
export const MATCHER_VERSION = 1

/** Words that start a bracket about who else is on the song, or where it was played: "(feat. X)", "(Live at …)". */
const LEAD_WORDS = String.raw`feat|ft|featuring|with|prod|live`

/**
 * Words that make a bracket a version or upload label wherever they stand
 * in it: "(Digital Remaster)", "(2011 Remaster)", "[Official Music Video]",
 * "(From "Frozen")", "(Radio Edit)", "(Taylor's Version)".
 */
const LABEL_WORDS = String.raw`remaster(?:ed)?|official|video|audio|lyrics?|visuali[sz]er|explicit|clean|mono|stereo|version|edit|(?:re)?mix|bonus|hd|hq|4k|\d{3,4}p|m\/?v|from|soundtrack|ost|anniversary|deluxe|edition`

/** A bracket, closed or cut short, that labels a version or upload rather than naming the song. */
const LABEL_BRACKET = new RegExp(
  String.raw`\s*[([](?:\s*(?:${LEAD_WORDS})\b|[^)\]]*\b(?:${LABEL_WORDS})\b)[^)\]]*(?:[)\]]|$)`,
  "gi"
)

/** A " - Remastered 2011", " - Live at Wembley", " - From "Frozen"" tail. */
const LABEL_TAIL = new RegExp(String.raw`\s+[-–—]\s+[^-–—]*\b(?:${LABEL_WORDS}|live)\b.*$`, "i")

/** A " | Official Video" tail. */
const PIPE_TAIL = /\s+\|\s+.*$/

/** A "feat. X" outside brackets, at the end of a title. */
const FEAT_TAIL = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i

const DOUBLED_SPACES = /\s{2,}/g

/**
 * A title as the lyrics databases keep it: no "Artist - " around it, and
 * none of what music services add: "(feat. …)", "(Digital Remaster)", "-
 * Radio Edit", "[Official Video]". Brackets that are part of the name stay:
 * "(Sittin' On) The Dock of the Bay".
 */
export const plainTitle = (title: string, artist?: string): string => {
  const bare = artist === undefined ? title : cleanVideoTitle(title, [{ name: artist }])
  const plain = bare
    .replace(LABEL_BRACKET, " ")
    .replace(LABEL_TAIL, "")
    .replace(PIPE_TAIL, "")
    .replace(FEAT_TAIL, "")
    .replace(DOUBLED_SPACES, " ")
    .trim()
  return plain === "" ? title.trim() : plain
}

/** What joins several artists in one credit: "A & B", "A, B", "A feat. B", "A x B". */
const ARTIST_JOINER = /\s*(?:,|&|\+|\/|;|\bx\b|\band\b|\bwith\b|\bvs\.?|\bfeat\.?|\bft\.?|\bfeaturing\b)\s*/i

/** YouTube's channel suffixes: "Queen - Topic", "AdeleVEVO". */
const CHANNEL_SUFFIX = /\s*-\s*topic$|vevo$/i

/**
 * The names to ask LRCLIB under for a credit, best first: the whole credit
 * ("Simon & Garfunkel"), then the first artist it joins ("Bruno Mars" of
 * "Bruno Mars & Anderson .Paak").
 */
export const artistNames = (artist: string): ReadonlyArray<string> => {
  const whole = artist.replace(CHANNEL_SUFFIX, "").trim() || artist.trim()
  const first = whole.split(ARTIST_JOINER)[0]?.trim() ?? ""
  return Arr.dedupe(Arr.filter([whole, first], (name) => name !== ""))
}

const ACCENT = /\p{M}/gu
const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu

/** Lowercase letters and digits only, no accents, "&" as "and": "Beyoncé" -> "beyonce". */
export const comparable = (text: string): string =>
  text.normalize("NFKD").replace(ACCENT, "").toLowerCase().replace(/&/g, " and ").replace(NOT_LETTER_OR_DIGIT, "")

/** Any bracket, closed or cut short. */
const ANY_BRACKET = /\s*[([][^)\]]*(?:[)\]]|$)/g

/** A title's comparable forms: plain, and with every bracket left out ("Song (Who Loves Me)" is "Song"). */
const titleForms = (title: string, artist: string): ReadonlyArray<string> => {
  const plain = plainTitle(title, artist)
  return Arr.filter(Arr.dedupe([comparable(plain), comparable(plain.replace(ANY_BRACKET, ""))]), Str.isNonEmpty)
}

/** The same artist: the same name, or one name holding the other ("The Weeknd", "Weeknd"). */
const isSameName = (left: string, right: string): boolean =>
  left === right || (Math.min(left.length, right.length) >= 3 && (left.includes(right) || right.includes(left)))

/** What a title's labels say: its brackets and its " - " tail. */
const LABEL_TEXT = /[([]([^)\]]*)|\s[-–—]\s+(.*)$/g

/**
 * Label words for another performance or arrangement of the song, sung to
 * other timings: "(Live at Wembley)", "(Acoustic)", "(Club Remix)", "- Demo".
 */
const PERFORMANCE_WORD = /\b(live|remix|acoustic|unplugged|demo|slowed|sped)\b/gi

/**
 * The performance a title's labels name, as sorted lowercase words: "" for
 * the studio recording ("Live and Let Die" too: its name is not a label).
 */
export const performanceOf = (title: string): string =>
  pipe(
    Arr.fromIterable(title.matchAll(LABEL_TEXT)),
    Arr.flatMap((label) => Arr.fromIterable(`${label[1] ?? ""} ${label[2] ?? ""}`.matchAll(PERFORMANCE_WORD))),
    Arr.map(([word]) => word.toLowerCase()),
    Arr.dedupe,
    Arr.sort(Order.String),
    Arr.join(" ")
  )

/**
 * Whether a record is the song asked for: the same title, by one of the
 * same artists, and the same performance: a live take or a remix is timed
 * to other singing than the studio recording, either way round.
 */
export const isSameSong = (
  record: Pick<LrclibRecord, "trackName" | "artistName">,
  query: Pick<LyricsQuery, "title" | "artist">
): boolean => {
  const titles = titleForms(query.title, query.artist)
  const recordTitles = titleForms(record.trackName, record.artistName)
  const names = Arr.filter(Arr.map(artistNames(query.artist), comparable), Str.isNonEmpty)
  const recordNames = Arr.filter(
    Arr.map([record.artistName, ...record.artistName.split(ARTIST_JOINER)], comparable),
    Str.isNonEmpty
  )
  return (
    Arr.some(titles, (title) => Arr.contains(recordTitles, title)) &&
    Arr.some(names, (name) => Arr.some(recordNames, (other) => isSameName(name, other))) &&
    performanceOf(query.title) === performanceOf(record.trackName)
  )
}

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

/**
 * How closely a record's own title is the song's: 0 the catalog's title as
 * it is, 1 the plain title, 2 the same song under a label ("Song (Mono)").
 */
const titleRank = (record: LrclibRecord, query: LyricsQuery): number => {
  const recordTitle = comparable(record.trackName)
  return recordTitle === comparable(query.title)
    ? 0
    : recordTitle === comparable(plainTitle(query.title, query.artist))
      ? 1
      : 2
}

/** The closest title first, then the closest length. */
const byFit = (query: LyricsQuery) =>
  Order.combine(
    Order.mapInput(Order.Number, (record: LrclibRecord) => titleRank(record, query)),
    Order.mapInput(Order.Number, (record: LrclibRecord) => durationGap(record, query))
  )

/**
 * The best timed record: the same song (title and artist), not
 * instrumental, with timed lyrics that parse, and as long as the song,
 * since a copy of another length (a music video's intro, a radio edit)
 * would sing out of sync. The closest title, then the closest length, wins.
 */
export const bestMatch = (records: ReadonlyArray<LrclibRecord>, query: LyricsQuery): Option.Option<Lines> =>
  pipe(
    records,
    Arr.filter(
      (record) =>
        record.instrumental !== true &&
        durationGap(record, query) <= MAX_DURATION_GAP_SECONDS &&
        isSameSong(record, query)
    ),
    Arr.sort(byFit(query)),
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

/** One request to LRCLIB. */
export type Ask = Readonly<{ path: "/api/get" | "/api/search"; params: Readonly<Record<string, string>> }>

/**
 * What to ask LRCLIB for a song, in order, each once: the exact record for
 * the title, artist and length as the catalog has them, then for the plain
 * title, then searches under the plain title for each of the credit's
 * names, then a search on all the words.
 */
export const asksFor = (query: LyricsQuery): ReadonlyArray<Ask> => {
  const title = query.title.trim()
  const plain = plainTitle(title, query.artist)
  const names = artistNames(query.artist)
  const artist = names[0] ?? query.artist
  const duration = String(Math.round(query.durationSeconds))
  const asks: ReadonlyArray<Ask> = [
    { path: "/api/get", params: { track_name: title, artist_name: query.artist, duration } },
    { path: "/api/get", params: { track_name: plain, artist_name: artist, duration } },
    ...Arr.map(names, (name): Ask => ({ path: "/api/search", params: { track_name: plain, artist_name: name } })),
    { path: "/api/search", params: { q: `${artist} ${plain}` } }
  ]
  return Arr.dedupeWith(asks, (left, right) => JSON.stringify(left) === JSON.stringify(right))
}

const recordsOf = (path: Ask["path"], json: Option.Option<unknown>): ReadonlyArray<LrclibRecord> =>
  path === "/api/get"
    ? Option.toArray(Option.flatMap(json, decodeRecord))
    : pipe(
        Option.flatMap(json, decodeRecords),
        Option.getOrElse((): ReadonlyArray<unknown> => []),
        Arr.map((record) => decodeRecord(record)),
        Arr.getSomes
      )

/**
 * Timed lines for a song: each of `asksFor` in turn, until one answers
 * with a record that fits the song (`bestMatch`).
 */
export const fetchTimedLines = (
  client: HttpClient.HttpClient,
  baseUrl: string,
  query: LyricsQuery
): Effect.Effect<Option.Option<Lines>, LrclibError> =>
  Effect.gen(function* () {
    for (const ask of asksFor(query)) {
      const json = yield* getJson(client, urlOf(baseUrl, ask.path, ask.params))
      const match = bestMatch(recordsOf(ask.path, json), query)
      if (Option.isSome(match)) {
        return match
      }
    }
    return Option.none<Lines>()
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
