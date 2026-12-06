// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { DatabaseSync } from "node:sqlite"
import type { Lyrics, LyricsQuery } from "@karaoke/api"
import { LyricLine, LyricsNotFound } from "@karaoke/api"
import {
  Array as Arr,
  type Cause,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  Scope
} from "effect"
import { tidyLines } from "./lrc.ts"
import { Lrclib, type LrclibError, MATCHER_VERSION } from "./lrclib.ts"

/*
 * Timed lyrics, from LRCLIB, kept in a SQLite file so each song is looked
 * up once. A song LRCLIB had nothing for is asked again after a week, since
 * its database keeps growing, or as soon as the matcher changes
 * (`MATCHER_VERSION`), since it may find it now. A failed lookup is not kept.
 */

/** Shown as where the lyrics came from. */
export const LYRICS_SOURCE = "LRCLIB"

/** A lookup that takes longer than this has failed. */
export const LOOKUP_TIMEOUT = Duration.seconds(20)

export const MISS_RETRY_MS = 7 * 24 * 60 * 60 * 1000

/** The cache's file, inside the data directory. */
const DATABASE_FILE = "lyrics.sqlite"

const MIGRATIONS: ReadonlyArray<string> = [
  `
  CREATE TABLE timed_lyrics (
    query_key TEXT PRIMARY KEY,
    lines TEXT,
    fetched_at INTEGER NOT NULL
  ) STRICT;
  `,
  // The matcher a row was looked up with; rows from before it was kept count as 0.
  "ALTER TABLE timed_lyrics ADD COLUMN matcher INTEGER NOT NULL DEFAULT 0;"
]

type Lines = ReadonlyArray<LyricLine>

const LinesJson = Schema.fromJsonString(Schema.toCodecJson(Schema.Array(LyricLine)))

const encodeLines = Schema.encodeSync(LinesJson)
const decodeLines = Schema.decodeUnknownOption(LinesJson)

const CacheRow = Schema.Struct({
  lines: Schema.NullOr(Schema.String),
  fetched_at: Schema.Number,
  matcher: Schema.Number
})
const decodeCacheRow = Schema.decodeUnknownOption(CacheRow)

const VersionRow = Schema.Struct({ user_version: Schema.Number })
const decodeVersionRow = Schema.decodeUnknownOption(VersionRow)

/** What the cache knows about a song: timed lines, none, or nothing yet. */
type Cached = Option.Option<Option.Option<Lines>>

export interface LyricsCache {
  readonly get: (key: string, now: number) => Cached
  readonly put: (key: string, maybeLines: Option.Option<Lines>, now: number) => void
}

export const makeLyricsCache = (db: DatabaseSync): LyricsCache => {
  db.exec("PRAGMA journal_mode = WAL")
  const version = Option.match(decodeVersionRow(db.prepare("PRAGMA user_version").get()), {
    onNone: () => 0,
    onSome: (row) => row.user_version
  })
  if (version < MIGRATIONS.length) {
    db.exec("BEGIN")
    try {
      for (const step of MIGRATIONS.slice(version)) {
        db.exec(step)
      }
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`)
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }

  const select = db.prepare("SELECT lines, fetched_at, matcher FROM timed_lyrics WHERE query_key = ?")
  const upsert = db.prepare(
    `INSERT INTO timed_lyrics (query_key, lines, fetched_at, matcher) VALUES (?, ?, ?, ?)
     ON CONFLICT (query_key) DO UPDATE SET
       lines = excluded.lines, fetched_at = excluded.fetched_at, matcher = excluded.matcher`
  )

  /** A miss holds until a week has passed or the matcher has changed. */
  const isFreshMiss = (row: typeof CacheRow.Type, now: number) =>
    row.matcher >= MATCHER_VERSION && now - row.fetched_at < MISS_RETRY_MS

  return {
    get: (key, now) =>
      Option.flatMap(decodeCacheRow(select.get(key)), (row) =>
        row.lines === null
          ? isFreshMiss(row, now)
            ? Option.some(Option.none())
            : Option.none()
          : Option.map(decodeLines(row.lines), tidyLines)
      ),
    put: (key, maybeLines, now) => {
      upsert.run(key, Option.getOrNull(Option.map(maybeLines, encodeLines)), now, MATCHER_VERSION)
    }
  }
}

/** The cache key of a query: its title, artist, and length. */
export const keyOf = (query: LyricsQuery): string => JSON.stringify([query.title, query.artist, query.durationSeconds])

/** Plain lyrics, read off the timed lines. */
const plainText = (lines: Lines): string =>
  Arr.filter(lines, (line) => line.text !== "")
    .map((line) => line.text)
    .join("\n")

export type FetchLines = (query: LyricsQuery) => Effect.Effect<Option.Option<Lines>, LrclibError>

/** Why a song's lyrics could not be looked up: LRCLIB failed, or took too long. */
export type LyricsLookupError = LrclibError | Cause.TimeoutError

/** One lookup's outcome: the lines (or none), or why LRCLIB could not be asked. */
type Outcome = Result.Result<Option.Option<Lines>, LyricsLookupError>

export class TimedLyrics extends Context.Service<
  TimedLyrics,
  {
    /** A song's timed lyrics, from the cache or LRCLIB. */
    readonly lookup: (query: LyricsQuery) => Effect.Effect<Lyrics, LyricsNotFound | LyricsLookupError>
  }
>()("karaoke/TimedLyrics") {}

/**
 * Builds the service on a cache and a fetcher. A lookup runs in the
 * service's scope, so a request that stops waiting still lets it finish and
 * be kept; two requests for one song share a lookup.
 */
export const makeTimedLyrics = Effect.fnUntraced(function* (
  cache: LyricsCache,
  fetchLines: FetchLines,
  now: () => number
) {
  const scope = yield* Scope.Scope
  const pending = new Map<string, Deferred.Deferred<Outcome>>()

  const lookUp = (key: string, query: LyricsQuery): Effect.Effect<Deferred.Deferred<Outcome>> =>
    Effect.gen(function* () {
      const existing = pending.get(key)
      if (existing !== undefined) {
        return existing
      }
      const deferred = yield* Deferred.make<Outcome>()
      pending.set(key, deferred)
      // Unmarked before anyone waiting resumes, so a later ask looks again.
      const settle = (outcome: Outcome) =>
        Effect.sync(() => pending.delete(key)).pipe(Effect.andThen(Deferred.succeed(deferred, outcome)))
      yield* fetchLines(query).pipe(
        Effect.timeout(LOOKUP_TIMEOUT),
        // Only an answer is kept: a failure or a timeout is asked again next time.
        Effect.tap((maybeLines) => Effect.sync(() => cache.put(key, maybeLines, now()))),
        Effect.result,
        Effect.flatMap(settle),
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Effect.sync(() => pending.delete(key)).pipe(Effect.andThen(Deferred.failCause(deferred, exit.cause)))
            : Effect.void
        ),
        Effect.forkIn(scope)
      )
      return deferred
    })

  const linesFor = (query: LyricsQuery): Effect.Effect<Outcome> => {
    const key = keyOf(query)
    return Option.match(cache.get(key, now()), {
      onSome: (cached) => Effect.succeed(Result.succeed(cached)),
      onNone: () => lookUp(key, query).pipe(Effect.flatMap((deferred) => Deferred.await(deferred)))
    })
  }

  return TimedLyrics.of({
    lookup: Effect.fn("TimedLyrics.lookup")(function* (query) {
      const outcome = yield* linesFor(query)
      if (Result.isFailure(outcome)) {
        return yield* outcome.failure
      }
      const maybeLines = outcome.success
      if (Option.isNone(maybeLines)) {
        return yield* new LyricsNotFound({ title: query.title, artist: query.artist })
      }
      const lines = maybeLines.value
      return { text: plainText(lines), source: LYRICS_SOURCE, lines }
    })
  })
})

/**
 * Keeps the cache in `KARAOKE_DATA_DIR` (default `./data`) and asks `Lrclib`.
 * Needs `Lrclib`, `FileSystem` and `Path`.
 */
export const TimedLyricsLive = Layer.effect(
  TimedLyrics,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const lrclib = yield* Lrclib
    const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
    const directory = path.resolve(dataDir)
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new DatabaseSync(path.join(directory, DATABASE_FILE))),
      (database) => Effect.sync(() => database.close())
    )
    return yield* makeTimedLyrics(
      makeLyricsCache(db),
      (query) => lrclib.fetchTimedLines(query),
      () => Date.now()
    )
  })
)

/** In-memory SQLite cache backed by the `Lrclib` service in context. For tests. */
export const TimedLyricsMemory = Layer.effect(
  TimedLyrics,
  Effect.gen(function* () {
    const lrclib = yield* Lrclib
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new DatabaseSync(":memory:")),
      (database) => Effect.sync(() => database.close())
    )
    return yield* makeTimedLyrics(
      makeLyricsCache(db),
      (query) => lrclib.fetchTimedLines(query),
      () => Date.now()
    )
  })
)
