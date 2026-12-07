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
import {
  artistNames,
  asksFor,
  bestMatch,
  Lrclib,
  LrclibError,
  MATCHER_VERSION,
  performanceOf,
  plainTitle,
  queryOf,
  USER_AGENT
} from "../src/lyrics/lrclib.ts"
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

  it("plain titles drop remaster, video, soundtrack, live and feature labels", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["Bohemian Rhapsody (Digital Remaster)", "Queen", "Bohemian Rhapsody"],
      ["Bohemian Rhapsody - Remastered 2011", "Queen", "Bohemian Rhapsody"],
      ["Hey Jude - Remastered 2015", "The Beatles", "Hey Jude"],
      ["Rick Astley - Never Gonna Give You Up (Official Music Video)", "Rick Astley", "Never Gonna Give You Up"],
      ["Take On Me (Official Video) [Remastered in 4K]", "a-ha", "Take On Me"],
      ['Let It Go (From "Frozen"/Soundtrack Version)', "Idina Menzel", "Let It Go"],
      ["Dancing Queen [Official Lyric Video]", "ABBA", "Dancing Queen"],
      ["Mr. Brightside | Official Video", "The Killers", "Mr. Brightside"],
      ["Somebody To Love (Live)", "Queen", "Somebody To Love"],
      ["Don't Stop Me Now - Live at Wembley '86", "Queen", "Don't Stop Me Now"],
      ["Uptown Funk feat. Bruno Mars", "Mark Ronson", "Uptown Funk"],
      ["Love Story (Taylor's Version)", "Taylor Swift", "Love Story"],
      ["(I Can't Get No) Satisfaction", "The Rolling Stones", "(I Can't Get No) Satisfaction"],
      ["(Everything I Do) I Do It For You", "Bryan Adams", "(Everything I Do) I Do It For You"],
      ["Live and Let Die", "Wings", "Live and Let Die"],
      ["Mix-Up", "Someone", "Mix-Up"]
    ]
    for (const [title, artist, plain] of cases) {
      assert.strictEqual(plainTitle(title, artist), plain, title)
    }
  })

  it("asks under the whole credit, then its first artist, without channel suffixes", () => {
    assert.deepStrictEqual(artistNames("Queen"), ["Queen"])
    assert.deepStrictEqual(artistNames("Queen - Topic"), ["Queen"])
    assert.deepStrictEqual(artistNames("AdeleVEVO"), ["Adele"])
    assert.deepStrictEqual(artistNames("Simon & Garfunkel"), ["Simon & Garfunkel", "Simon"])
    assert.deepStrictEqual(artistNames("Mark Ronson feat. Bruno Mars"), ["Mark Ronson feat. Bruno Mars", "Mark Ronson"])
    assert.deepStrictEqual(artistNames("Lady Gaga, Bradley Cooper"), ["Lady Gaga, Bradley Cooper", "Lady Gaga"])
  })

  it("a record of the right length is still another song when its title or artist differs", () => {
    const named = (trackName: string, artistName: string, syncedLyrics: string) => ({
      trackName,
      artistName,
      duration: 200,
      instrumental: false,
      syncedLyrics
    })
    assert.deepStrictEqual(
      bestMatch(
        [
          named("Other Song", "Artist", "[00:01.00] Wrong song"),
          named("Song", "Someone Else", "[00:01.00] Wrong artist")
        ],
        query
      ),
      Option.none()
    )
    assert.deepStrictEqual(
      bestMatch([named("Song", "Artist & Friend", "[00:01.00] Joint credit")], {
        title: "Song (feat. Friend) [Official Video]",
        artist: "Artist",
        durationSeconds: 200
      }),
      Option.some([line(1, "Joint credit")])
    )
  })

  it("prefers the record under the plain title over a labelled one of a closer length", () => {
    assert.deepStrictEqual(
      bestMatch(
        [
          { ...record(200, "[00:01.00] Live take"), trackName: "Song (Live)" },
          { ...record(201, "[00:01.00] Album take"), trackName: "Song" }
        ],
        query
      ),
      Option.some([line(1, "Album take")])
    )
  })

  it("reads the performance off a title's labels, not its name", () => {
    assert.strictEqual(performanceOf("Song"), "")
    assert.strictEqual(performanceOf("Bohemian Rhapsody (Remastered 2011)"), "")
    assert.strictEqual(performanceOf("Live and Let Die"), "")
    assert.strictEqual(performanceOf("Somebody To Love (Live)"), "live")
    assert.strictEqual(performanceOf("Don't Stop Me Now - Live at Wembley '86"), "live")
    assert.strictEqual(performanceOf("Song (Club Remix) [Live]"), "live remix")
  })

  it("a live take or a remix is never timed to the studio recording, nor the other way round", () => {
    const titled = (trackName: string, syncedLyrics: string) => ({ ...record(200, syncedLyrics), trackName })
    const studio = titled("Song", "[00:01.00] Studio")
    const live = titled("Song - Live at Wembley", "[00:01.00] Live")
    const remix = titled("Song (Club Remix)", "[00:01.00] Remix")
    const asked = (title: string) => ({ ...query, title })
    assert.deepStrictEqual(bestMatch([live, remix], query), Option.none())
    assert.deepStrictEqual(bestMatch([studio, remix], asked("Song (Live)")), Option.none())
    assert.deepStrictEqual(bestMatch([studio, live], asked("Song (Club Remix)")), Option.none())
    assert.deepStrictEqual(bestMatch([studio, live], asked("Song (Live)")), Option.some([line(1, "Live")]))
  })

  it("asks for the catalog's title, then the plain title, then searches, each once", () => {
    assert.deepStrictEqual(
      asksFor({ title: "Bohemian Rhapsody (Digital Remaster)", artist: "Queen", durationSeconds: 360 }),
      [
        {
          path: "/api/get",
          params: { track_name: "Bohemian Rhapsody (Digital Remaster)", artist_name: "Queen", duration: "360" }
        },
        { path: "/api/get", params: { track_name: "Bohemian Rhapsody", artist_name: "Queen", duration: "360" } },
        { path: "/api/search", params: { track_name: "Bohemian Rhapsody", artist_name: "Queen" } },
        { path: "/api/search", params: { q: "Queen Bohemian Rhapsody" } }
      ]
    )
    assert.deepStrictEqual(
      asksFor({ title: "Africa", artist: "Toto", durationSeconds: 296 }).map((ask) => ask.path),
      ["/api/get", "/api/search", "/api/search"]
    )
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

  const bohemian = (trackName: string, duration: number, syncedLyrics: string) => ({
    trackName,
    artistName: "Queen",
    duration,
    instrumental: false,
    syncedLyrics
  })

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
        { pathname: "/api/get", trackName: "Bohemian Rhapsody" },
        { pathname: "/api/search", trackName: "Bohemian Rhapsody" }
      ])
    })
  )

  it.effect("finds a remaster-labelled music video by its plain title, at the video's own length", () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const clientLayer = makeTestClient((_request, url) => {
        asked.push(`${url.pathname}?${url.searchParams}`)
        if (url.pathname === "/api/get") {
          return new Response(null, { status: 404 })
        }
        // Trimmed from LRCLIB's answer for "Bohemian Rhapsody" by Queen.
        return jsonResponse([
          bohemian("Bohemian Rhapsody", 355, "[00:00.13] Is this the real life? (album)"),
          bohemian("Bohemian Rhapsody (Live Aid)", 360, "[00:01.00] Live"),
          bohemian("Bohemian Rhapsody", 360, "[00:00.72] Is this the real life? (360)"),
          bohemian("Bohemian Rhapsody (Digital Remaster)", 354, "[00:00.50] Is this the real life? (354)")
        ])
      })

      const result = yield* Effect.gen(function* () {
        const lrclib = yield* Lrclib
        return yield* lrclib.fetchTimedLines({
          title: "Bohemian Rhapsody (Digital Remaster)",
          artist: "Queen",
          durationSeconds: 360
        })
      }).pipe(Effect.provide(Lrclib.layer.pipe(Layer.provide(clientLayer))))

      assert.deepStrictEqual(result, Option.some([line(0.72, "Is this the real life? (360)")]))
      assert.deepStrictEqual(asked, [
        "/api/get?track_name=Bohemian+Rhapsody+%28Digital+Remaster%29&artist_name=Queen&duration=360",
        "/api/get?track_name=Bohemian+Rhapsody&artist_name=Queen&duration=360",
        "/api/search?track_name=Bohemian+Rhapsody&artist_name=Queen"
      ])
    })
  )

  it.effect("never takes a timed copy of another length, however well it matches", () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const clientLayer = makeTestClient((_request, url) => {
        asked.push(url.pathname)
        return url.pathname === "/api/get"
          ? new Response(null, { status: 404 })
          : jsonResponse([bohemian("Bohemian Rhapsody", 355, "[00:00.13] Album length")])
      })

      const result = yield* Effect.gen(function* () {
        const lrclib = yield* Lrclib
        return yield* lrclib.fetchTimedLines({ title: "Bohemian Rhapsody", artist: "Queen", durationSeconds: 366 })
      }).pipe(Effect.provide(Lrclib.layer.pipe(Layer.provide(clientLayer))))

      assert.deepStrictEqual(result, Option.none())
      assert.deepStrictEqual(asked, ["/api/get", "/api/search", "/api/search"])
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

  it("asks again for a miss kept by an older matcher, but keeps its finds", () => {
    const db = new DatabaseSync(":memory:")
    try {
      const cache = makeLyricsCache(db)
      const missed = keyOf(query)
      const found = keyOf({ ...query, title: "Found" })
      cache.put(missed, Option.none(), 0)
      cache.put(found, Option.some(timed), 0)
      assert.deepStrictEqual(cache.get(missed, 1), Option.some(Option.none()))

      db.prepare("UPDATE timed_lyrics SET matcher = ?").run(MATCHER_VERSION - 1)
      assert.deepStrictEqual(cache.get(missed, 1), Option.none())
      assert.deepStrictEqual(cache.get(found, 1), Option.some(Option.some(timed)))
    } finally {
      db.close()
    }
  })

  it("upgrades a cache from before misses named their matcher", () => {
    const db = new DatabaseSync(":memory:")
    try {
      db.exec("CREATE TABLE timed_lyrics (query_key TEXT PRIMARY KEY, lines TEXT, fetched_at INTEGER NOT NULL) STRICT")
      db.exec("PRAGMA user_version = 1")
      db.prepare("INSERT INTO timed_lyrics VALUES (?, NULL, 0)").run(keyOf(query))
      const cache = makeLyricsCache(db)
      assert.deepStrictEqual(cache.get(keyOf(query), 1), Option.none())
      cache.put(keyOf(query), Option.none(), 1)
      assert.deepStrictEqual(cache.get(keyOf(query), 2), Option.some(Option.none()))
    } finally {
      db.close()
    }
  })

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
    "Africa::Toto::296",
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
      const query = { title: "Africa", artist: "Toto", durationSeconds: 296 }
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
      const result = yield* client.lyrics.getByVideoId({ params: { videoId: SongId.make("QAo_Ycocl1E") } })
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

// The real LRCLIB client against canned answers: what `GET /lyrics/:videoId`
// does for the music video that once played without lyrics.
const omvBohemian = new Song({
  videoId: SongId.make("fJ9rUzIMcZQ"),
  title: "Bohemian Rhapsody (Digital Remaster)",
  artists: [{ name: "Queen", id: "UCEPMVbUzImPl4p8k4LkGevA" }],
  durationSeconds: 360
})

const CannedLrclib = Lrclib.layer.pipe(
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            url.pathname === "/api/search" && url.searchParams.get("track_name") === "Bohemian Rhapsody"
              ? new Response(
                  JSON.stringify([
                    {
                      trackName: "Bohemian Rhapsody",
                      artistName: "Queen",
                      duration: 355,
                      syncedLyrics: "[00:00.13] 355"
                    },
                    {
                      trackName: "Bohemian Rhapsody",
                      artistName: "Queen",
                      duration: 360,
                      syncedLyrics: "[00:00.72] 360"
                    }
                  ]),
                  { status: 200, headers: { "content-type": "application/json" } }
                )
              : new Response(null, { status: 404 })
          )
        )
      )
    )
  )
)

const CannedLyricsLayer = Layer.mergeAll(
  LyricsHandlers.pipe(
    Layer.provide(TimedLyricsMemory),
    Layer.provide(CannedLrclib),
    Layer.provide(Catalog.makeMemoryLayer([omvBohemian]))
  ),
  HttpServer.layerServices
)

layer(CannedLyricsLayer)("Lyrics HTTP API over LRCLIB", (it) => {
  it.effect("finds timed lyrics as long as a remaster-labelled music video", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const result = yield* client.lyrics.getByVideoId({ params: { videoId: omvBohemian.videoId } })
      assert.deepStrictEqual(result.lines, [line(0.72, "360")])
    })
  )
})
