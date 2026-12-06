// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import type { LyricLine, LyricsQuery } from "@karaoke/api"
import { Api, Song, SongId } from "@karaoke/api"
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Option } from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse, HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { TestClock } from "effect/testing"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { LyricsHandlers } from "../src/http.ts"
import { isUnsung, parseLrc } from "../src/lyrics/lrc.ts"
import { bestMatch, Lrclib, LrclibError, plainTitle, queryOf, USER_AGENT } from "../src/lyrics/lrclib.ts"
import {
  keyOf,
  LOOKUP_TIMEOUT,
  LYRICS_SOURCE,
  MISS_RETRY_MS,
  makeLyricsCache,
  makeTimedLyrics,
  TimedLyrics,
  TimedLyricsLive,
  TimedLyricsMemory
} from "../src/lyrics/service.ts"

const line = (startSeconds: number, text: string): LyricLine => ({
  startSeconds,
  text,
  words: []
})

describe("parseLrc", () => {
  it("reads timed lines in order and skips tags", () => {
    assert.deepStrictEqual(
      parseLrc(
        [
          "[ar:Rick Astley]",
          "[00:22.82] You know the rules",
          "[00:18.89] We are no strangers",
          "[1:02.5]Last line"
        ].join("\n")
      ),
      Option.some([line(18.89, "We are no strangers"), line(22.82, "You know the rules"), line(62.5, "Last line")])
    )
  })

  it("a line with several times repeats", () => {
    assert.deepStrictEqual(
      parseLrc("[00:10.00][00:30.00] Chorus\n[00:20.00] Verse"),
      Option.some([line(10, "Chorus"), line(20, "Verse"), line(30, "Chorus")])
    )
  })

  it("words keep their spacing", () => {
    assert.deepStrictEqual(
      parseLrc("[00:18.89] <00:18.89>We are <00:19.53>no <00:20.07>strangers"),
      Option.some([
        {
          startSeconds: 18.89,
          text: "We are no strangers",
          words: [
            { startSeconds: 18.89, text: "We are " },
            { startSeconds: 19.53, text: "no " },
            { startSeconds: 20.07, text: "strangers" }
          ]
        }
      ])
    )
  })

  it("keeps one break after singing, and the outro", () => {
    assert.deepStrictEqual(
      parseLrc(["[00:01.00]", "[00:05.00] One", "[00:09.00]", "[00:10.00]", "[00:20.00] Two", "[00:30.00]"].join("\n")),
      Option.some([line(5, "One"), line(9, ""), line(20, "Two"), line(30, "")])
    )
  })

  it("turns credits and instrumental markers into breaks", () => {
    assert.deepStrictEqual(
      parseLrc(
        [
          "[00:00.00] 作词 : Thomas Bangalter",
          "[00:00.50] 作曲 : Guy-Manuel de Homem-Christo",
          "[00:01.00] Lyrics by: Daft Punk",
          "[00:05.00] One",
          "[00:09.00] Instrumentals",
          "[00:15.00] Two",
          "[00:20.00] ♪",
          "[00:25.00] Three",
          "[00:30.00] (Instrumental break)",
          "[00:31.00] [Chorus]",
          "[00:35.00] Four",
          "[00:40.00] Produced by Pharrell Williams"
        ].join("\n")
      ),
      Option.some([
        line(5, "One"),
        line(9, ""),
        line(15, "Two"),
        line(20, ""),
        line(25, "Three"),
        line(30, ""),
        line(35, "Four"),
        line(40, "")
      ])
    )
  })

  it("shifts line and word times by the offset tag and clamps at zero", () => {
    assert.deepStrictEqual(
      parseLrc("[offset:-500]\n[00:01.00] Later\n[00:05.00] <00:05.00>A <00:05.50>word"),
      Option.some([
        line(1.5, "Later"),
        {
          startSeconds: 5.5,
          text: "A word",
          words: [
            { startSeconds: 5.5, text: "A " },
            { startSeconds: 6, text: "word" }
          ]
        }
      ])
    )
    assert.deepStrictEqual(
      parseLrc("[offset:+1000]\n[00:00.50] Early\n[00:05.50] Sooner"),
      Option.some([line(0, "Early"), line(4.5, "Sooner")])
    )
  })

  it("keeps sung lines that only look like credits", () => {
    const sung = [
      "Music is my life",
      "Written in the stars",
      "Written by a fool in love",
      "Music by the river",
      "Instrumental to my heart",
      "Lyrics on my mind",
      "Produce something new",
      "(Hoo!)",
      "(I love my father)",
      "Words: they never mean a thing"
    ]
    assert.deepStrictEqual(sung.filter(isUnsung), [])
  })

  it("none when nothing is sung", () => {
    assert.deepStrictEqual(parseLrc("[00:01.00]\n[ti:Song]\nplain text"), Option.none())
  })
})

describe("matching", () => {
  const query: LyricsQuery = { title: "Song", artist: "Artist", durationSeconds: 200 }
  const record = (duration: number | null, syncedLyrics: string | null, instrumental = false) => ({
    trackName: "Song",
    artistName: "Artist",
    duration,
    instrumental,
    syncedLyrics
  })

  it("the closest length within two seconds wins", () => {
    assert.deepStrictEqual(
      bestMatch(
        [
          record(205, "[00:01.00] Too long"),
          record(201.5, "[00:01.00] Close"),
          record(200.4, "[00:01.00] Closest"),
          record(200, null)
        ],
        query
      ),
      Option.some([line(1, "Closest")])
    )
  })

  it("nothing when only other lengths or instrumentals match", () => {
    assert.deepStrictEqual(
      bestMatch(
        [record(230, "[00:01.00] Video"), record(200, "[00:01.00] x", true), record(null, "[00:01.00] x")],
        query
      ),
      Option.none()
    )
  })

  it("plain titles drop what music services add", () => {
    assert.strictEqual(plainTitle("Bohemian Rhapsody (Remastered 2011)"), "Bohemian Rhapsody")
    assert.strictEqual(plainTitle("Song (feat. Someone) [Official Video]"), "Song")
    assert.strictEqual(plainTitle("Song - 2009 Remaster"), "Song")
    assert.strictEqual(plainTitle("(Sittin’ On) The Dock of the Bay"), "(Sittin’ On) The Dock of the Bay")
  })

  it("a song without a length or artist is not looked up", () => {
    assert.deepStrictEqual(
      queryOf(new Song({ videoId: SongId.make("abcdef12345"), title: "Song", artists: [{ name: "Artist" }] })),
      Option.none()
    )
    assert.deepStrictEqual(
      queryOf(new Song({ videoId: SongId.make("abcdef12345"), title: "Song", artists: [], durationSeconds: 200 })),
      Option.none()
    )
    assert.deepStrictEqual(
      queryOf(
        new Song({
          videoId: SongId.make("abcdef12345"),
          title: "Song",
          artists: [{ name: "First" }, { name: "Second" }],
          durationSeconds: 200
        })
      ),
      Option.some({ title: "Song", artist: "First", durationSeconds: 200 })
    )
  })
})

describe("Lrclib", () => {
  const makeTestClient = (
    handler: (request: HttpClientRequest.HttpClientRequest, url: URL) => Response
  ): Layer.Layer<HttpClient.HttpClient> =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) => Effect.succeed(HttpClientResponse.fromWeb(request, handler(request, url))))
    )

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

  it.effect("sends the generic User-Agent and uses /api/get when duration matches", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: URL; userAgent: string | undefined }> = []
      const clientLayer = makeTestClient((request, url) => {
        seen.push({ url, userAgent: request.headers["user-agent"] })
        return jsonResponse({
          trackName: "Africa",
          artistName: "Toto",
          duration: 295.4,
          instrumental: false,
          syncedLyrics: "[00:05.00] I hear the drums echoing tonight"
        })
      })

      const result = yield* Effect.gen(function* () {
        const lrclib = yield* Lrclib
        return yield* lrclib.fetchTimedLines({ title: "Africa", artist: "Toto", durationSeconds: 295 })
      }).pipe(Effect.provide(Lrclib.layer.pipe(Layer.provide(clientLayer))))

      assert.deepStrictEqual(result, Option.some([line(5, "I hear the drums echoing tonight")]))
      assert.strictEqual(seen.length, 1)
      assert.strictEqual(seen[0]?.userAgent, USER_AGENT)
      assert.strictEqual(seen[0]?.url.pathname, "/api/get")
      assert.strictEqual(seen[0]?.url.searchParams.get("duration"), "295")
    })
  )

  it.effect("falls back to /api/search with the plain title when /api/get misses or is out of range", () =>
    Effect.gen(function* () {
      const paths: Array<{ pathname: string; trackName: string | null }> = []
      const clientLayer = makeTestClient((_request, url) => {
        paths.push({ pathname: url.pathname, trackName: url.searchParams.get("track_name") })
        if (url.pathname === "/api/get") {
          return new Response(null, { status: 404 })
        }
        return jsonResponse([
          {
            trackName: "Bohemian Rhapsody",
            artistName: "Queen",
            duration: 360,
            instrumental: false,
            syncedLyrics: "[00:01.00] Wrong length"
          },
          {
            trackName: "Bohemian Rhapsody",
            artistName: "Queen",
            duration: 354.5,
            instrumental: false,
            syncedLyrics: "[00:01.00] Is this the real life?"
          }
        ])
      })

      const result = yield* Effect.gen(function* () {
        const lrclib = yield* Lrclib
        return yield* lrclib.fetchTimedLines({
          title: "Bohemian Rhapsody (Remastered 2011)",
          artist: "Queen",
          durationSeconds: 355
        })
      }).pipe(Effect.provide(Lrclib.layer.pipe(Layer.provide(clientLayer))))

      assert.deepStrictEqual(result, Option.some([line(1, "Is this the real life?")]))
      assert.deepStrictEqual(paths, [
        { pathname: "/api/get", trackName: "Bohemian Rhapsody (Remastered 2011)" },
        { pathname: "/api/search", trackName: "Bohemian Rhapsody" }
      ])
    })
  )

  it.effect("fails with LrclibError on non-2xx responses", () =>
    Effect.gen(function* () {
      const clientLayer = makeTestClient(() => new Response("upstream error", { status: 503 }))
      const error = yield* Effect.gen(function* () {
        const lrclib = yield* Lrclib
        return yield* lrclib.fetchTimedLines({ title: "Africa", artist: "Toto", durationSeconds: 295 })
      }).pipe(Effect.provide(Lrclib.layer.pipe(Layer.provide(clientLayer))), Effect.flip)

      assert.strictEqual(error._tag, "LrclibError")
      assert.include(error.message, "503")
    })
  )
})

describe("TimedLyrics service", () => {
  const query: LyricsQuery = { title: "Song", artist: "Artist", durationSeconds: 200 }
  const timed = [line(1, "Timed"), line(5, ""), line(10, "Second")]
  const expectedLyrics = { text: "Timed\nSecond", source: LYRICS_SOURCE, lines: timed }

  const makeService = (
    fetchLines: (query: LyricsQuery) => Effect.Effect<Option.Option<ReadonlyArray<LyricLine>>, LrclibError>,
    now: () => number
  ) =>
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(":memory:")),
        (database) => Effect.sync(() => database.close())
      )
      return yield* makeTimedLyrics(makeLyricsCache(db), fetchLines, now)
    })

  it.effect("looks up synced lyrics once and serves subsequent calls from cache", () =>
    Effect.gen(function* () {
      const calls: Array<LyricsQuery> = []
      const service = yield* makeService(
        (asked) =>
          Effect.sync(() => {
            calls.push(asked)
            return Option.some(timed)
          }),
        () => 0
      )

      const first = yield* service.lookup(query)
      const second = yield* service.lookup(query)
      assert.deepStrictEqual(first, expectedLyrics)
      assert.deepStrictEqual(second, expectedLyrics)
      assert.strictEqual(calls.length, 1)
    })
  )

  it("takes credits out of copies kept before they were filtered", () => {
    const db = new DatabaseSync(":memory:")
    try {
      const cache = makeLyricsCache(db)
      const key = keyOf(query)
      cache.put(
        key,
        Option.some([line(0, "Instrumentals"), line(5, "One"), line(9, "Instrumentals"), line(15, "Two")]),
        0
      )
      assert.deepStrictEqual(
        cache.get(key, 1),
        Option.some(Option.some([line(5, "One"), line(9, ""), line(15, "Two")]))
      )
    } finally {
      db.close()
    }
  })

  it.effect("caches a miss for a week, then asks again", () =>
    Effect.gen(function* () {
      let now = 0
      const calls: Array<LyricsQuery> = []
      let answer: Option.Option<ReadonlyArray<LyricLine>> = Option.none()
      const service = yield* makeService(
        (asked) =>
          Effect.sync(() => {
            calls.push(asked)
            return answer
          }),
        () => now
      )

      const first = yield* service.lookup(query).pipe(Effect.flip)
      const second = yield* service.lookup(query).pipe(Effect.flip)
      assert.strictEqual(first._tag, "LyricsNotFound")
      assert.strictEqual(second._tag, "LyricsNotFound")
      assert.strictEqual(calls.length, 1)

      now = MISS_RETRY_MS + 1
      answer = Option.some(timed)
      const third = yield* service.lookup(query)
      assert.deepStrictEqual(third, expectedLyrics)
      assert.strictEqual(calls.length, 2)
    })
  )

  it.effect("does not cache upstream failures", () =>
    Effect.gen(function* () {
      let attempts = 0
      const service = yield* makeService(
        () =>
          Effect.suspend(() => {
            attempts += 1
            return attempts === 1
              ? Effect.fail(new LrclibError({ message: "LRCLIB answered 500" }))
              : Effect.succeed(Option.some(timed))
          }),
        () => 0
      )

      const first = yield* service.lookup(query).pipe(Effect.flip)
      assert.strictEqual(first._tag, "LrclibError")

      const second = yield* service.lookup(query)
      assert.deepStrictEqual(second, expectedLyrics)
      assert.strictEqual(attempts, 2)
    })
  )

  it.effect("shares one in-flight lookup across concurrent callers", () =>
    Effect.gen(function* () {
      let calls = 0
      const gate = yield* Deferred.make<Option.Option<ReadonlyArray<LyricLine>>>()
      const service = yield* makeService(
        () =>
          Effect.suspend(() => {
            calls += 1
            return Deferred.await(gate)
          }),
        () => 0
      )

      const firstFiber = yield* Effect.forkChild(service.lookup(query))
      const secondFiber = yield* Effect.forkChild(service.lookup(query))
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, Option.some(timed))

      const [first, second] = yield* Effect.all([Fiber.join(firstFiber), Fiber.join(secondFiber)])
      assert.deepStrictEqual(first, expectedLyrics)
      assert.deepStrictEqual(second, expectedLyrics)
      assert.strictEqual(calls, 1)
    })
  )

  it.effect("times out a slow lookup and does not cache the timeout", () =>
    Effect.gen(function* () {
      let attempts = 0
      const service = yield* makeService(
        () =>
          Effect.suspend(() => {
            attempts += 1
            return attempts === 1 ? Effect.never : Effect.succeed(Option.some(timed))
          }),
        () => 0
      )

      const fiber = yield* Effect.forkChild(service.lookup(query).pipe(Effect.flip))
      yield* TestClock.adjust(LOOKUP_TIMEOUT)
      const error = yield* Fiber.join(fiber)
      assert.strictEqual(error._tag, "TimeoutError")

      const retry = yield* service.lookup(query)
      assert.deepStrictEqual(retry, expectedLyrics)
      assert.strictEqual(attempts, 2)
    })
  )

  it.effect("persists cached lyrics in KARAOKE_DATA_DIR across restarts", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-lyrics-"))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
      )
      const envLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KARAOKE_DATA_DIR: dir } }))

      let calls = 0
      const makeLiveLayer = () =>
        TimedLyricsLive.pipe(
          Layer.provide(
            Layer.succeed(Lrclib, {
              fetchTimedLines: () =>
                Effect.sync(() => {
                  calls += 1
                  return Option.some(timed)
                })
            })
          ),
          Layer.provide(envLayer),
          Layer.provide(NodeServices.layer)
        )

      const first = yield* Effect.gen(function* () {
        const lyrics = yield* TimedLyrics
        return yield* lyrics.lookup(query)
      }).pipe(Effect.provide(makeLiveLayer()))

      const second = yield* Effect.gen(function* () {
        const lyrics = yield* TimedLyrics
        return yield* lyrics.lookup(query)
      }).pipe(Effect.provide(makeLiveLayer()))

      assert.deepStrictEqual(first, expectedLyrics)
      assert.deepStrictEqual(second, expectedLyrics)
      assert.strictEqual(calls, 1)
    })
  )
})

const testCatalog = new Map<string, ReadonlyArray<LyricLine>>([
  [
    "Africa::Toto::295",
    [
      {
        startSeconds: 5,
        text: "I hear the drums echoing tonight",
        words: [
          { startSeconds: 5, text: "I " },
          { startSeconds: 5.4, text: "hear " },
          { startSeconds: 5.8, text: "the drums echoing tonight" }
        ]
      }
    ]
  ]
])

let apiLrclibCalls = 0

const TestLrclib = Layer.succeed(Lrclib, {
  fetchTimedLines: (query) =>
    Effect.sync(() => {
      apiLrclibCalls += 1
      return Option.fromUndefinedOr(testCatalog.get(`${query.title}::${query.artist}::${query.durationSeconds}`))
    })
})

const makeClient = HttpApiTest.groups(Api, ["lyrics"])

const LyricsApiTestLayer = Layer.mergeAll(
  LyricsHandlers.pipe(
    Layer.provide(TimedLyricsMemory),
    Layer.provide(TestLrclib),
    Layer.provide(
      Catalog.makeMemoryLayer([
        ...SEED_SONGS,
        new Song({ videoId: SongId.make("nodur123456"), title: "No Length", artists: [{ name: "Artist" }] })
      ])
    )
  ),
  HttpServer.layerServices
)

layer(LyricsApiTestLayer)("Lyrics HTTP API", (it) => {
  it.effect("returns synced lyrics for a matching song and caches repeats", () =>
    Effect.gen(function* () {
      const callsBefore = apiLrclibCalls
      const client = yield* makeClient
      const query = { title: "Africa", artist: "Toto", durationSeconds: 295 }
      const first = yield* client.lyrics.lookup({ query })
      const second = yield* client.lyrics.lookup({ query })
      assert.deepStrictEqual(second, first)
      assert.strictEqual(first.source, LYRICS_SOURCE)
      assert.strictEqual(first.text, "I hear the drums echoing tonight")
      assert.strictEqual(first.lines.length, 1)
      assert.strictEqual(first.lines[0]?.words.length, 3)
      assert.strictEqual(apiLrclibCalls - callsBefore, 1)
    })
  )

  it.effect("returns LyricsNotFound (404) when no synced lyrics exist", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const error = yield* client.lyrics
        .lookup({ query: { title: "Unknown", artist: "Nobody", durationSeconds: 180 } })
        .pipe(Effect.flip)
      assert.strictEqual(error._tag, "LyricsNotFound")
      if (error._tag === "LyricsNotFound") {
        assert.strictEqual(error.title, "Unknown")
        assert.strictEqual(error.artist, "Nobody")
      }
    })
  )

  it.effect("resolves synced lyrics by catalog videoId", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const result = yield* client.lyrics.getByVideoId({ params: { videoId: SongId.make("FTQbiNvZqaY") } })
      assert.strictEqual(result.source, LYRICS_SOURCE)
      assert.strictEqual(result.text, "I hear the drums echoing tonight")
    })
  )

  it.effect("returns SongNotFound for an unknown videoId and LyricsNotFound when a song has no duration", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const missingSong = yield* client.lyrics
        .getByVideoId({ params: { videoId: SongId.make("missing1234") } })
        .pipe(Effect.flip)
      assert.strictEqual(missingSong._tag, "SongNotFound")

      const noDuration = yield* client.lyrics
        .getByVideoId({ params: { videoId: SongId.make("nodur123456") } })
        .pipe(Effect.flip)
      assert.strictEqual(noDuration._tag, "LyricsNotFound")
    })
  )
})
