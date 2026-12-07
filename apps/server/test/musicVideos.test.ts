import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import { Api, type MusicVideo, MusicVideoNotReady, NoMusicVideo, Song, SongId } from "@karaoke/api"
import { ConfigProvider, Duration, Effect, Exit, Layer, Option, Schedule } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { afterAll } from "vitest"
import { AudioUnavailableError } from "../src/audio/audio.ts"
import { AudioStore } from "../src/audio/audioStore.ts"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { rememberSwap } from "../src/catalog/swaps.ts"
import { KeyShifts } from "../src/karaoke/keyService.ts"
import { KaraokeHandlers } from "../src/karaoke/routes.ts"
import { KaraokePrep } from "../src/karaoke/service.ts"
import { Queue } from "../src/Queue.ts"
import {
  candidateRank,
  pickMusicVideo,
  rankedCandidates,
  rejection,
  type VideoCandidate
} from "../src/video/candidates.ts"
import { frameMotion, isStillPicture, motionTimes } from "../src/video/motion.ts"
import { VideoRoutes } from "../src/video/routes.ts"
import { VideoSearch, withSwapped } from "../src/video/search.ts"
import { isCurrent, MATCH_VERSION, MusicVideos, MusicVideosLive, VideoMatcher } from "../src/video/service.ts"
import { VideoStore, VideoUnavailable, videoFormat, videosToEvict } from "../src/video/store.ts"

const antiHero = new Song({
  videoId: SongId.make("ATVantihero"),
  title: "Anti-Hero",
  artists: [{ name: "Taylor Swift", id: "UCPC0L1d253x-KuMNwa05TpA" }],
  durationSeconds: 201
})

const candidate = (overrides: Partial<VideoCandidate>): VideoCandidate => ({
  videoId: "b1kbLwvqugk",
  title: "Anti-Hero (Official Music Video)",
  artists: [{ name: "Taylor Swift", id: "UCPC0L1d253x-KuMNwa05TpA" }],
  durationSeconds: 310,
  ...overrides
})

describe("which video is the song's music video", () => {
  it("takes the official video by the song's artist", () => {
    assert.isTrue(Option.isNone(rejection(antiHero, candidate({}))))
    assert.isTrue(Option.isNone(rejection(antiHero, candidate({ title: "Taylor Swift - Anti-Hero (Official Video)" }))))
  })

  it("matches the artist by name when the pages differ", () => {
    assert.isTrue(Option.isNone(rejection(antiHero, candidate({ artists: [{ name: "Taylor Swift" }] }))))
  })

  it("turns down other uploaders, lyric videos, live takes, remixes and other songs", () => {
    const why = (overrides: Partial<VideoCandidate>) => Option.getOrUndefined(rejection(antiHero, candidate(overrides)))
    assert.strictEqual(why({ artists: [{ name: "Creative Chaos", id: "UCAKAf5d5" }] }), "not by the song's artist")
    assert.strictEqual(why({ title: "Taylor Swift - Anti-Hero (Lyrics)" }), "a lyrics video")
    assert.strictEqual(why({ title: "Anti-Hero (Lyric Video)" }), "a lyric video")
    assert.strictEqual(why({ title: "Anti-Hero (Live from The Eras Tour)" }), "a live video")
    assert.strictEqual(why({ title: "Anti-Hero (ILLENIUM Remix)" }), "a remix video")
    assert.strictEqual(why({ title: "The Fate of Ophelia" }), "called something else")
    assert.strictEqual(why({ durationSeconds: 90 }), "too short or too long")
    assert.strictEqual(why({ durationSeconds: 400 }), "too short or too long")
  })

  it("keeps a word the song's own title has", () => {
    const song = new Song({
      videoId: SongId.make("ATVliveforever"),
      title: "Live Forever",
      artists: [{ name: "Oasis" }]
    })
    assert.isTrue(
      Option.isNone(
        rejection(song, {
          videoId: "liveforever1",
          title: "Live Forever (Official Video)",
          artists: [{ name: "Oasis" }],
          durationSeconds: undefined
        })
      )
    )
  })

  it("leaves remaster labels and featured artists out of the title", () => {
    const song = new Song({
      videoId: SongId.make("ATVbohemian1"),
      title: "Bohemian Rhapsody (Remastered 2011)",
      artists: [{ name: "Queen" }],
      durationSeconds: 355
    })
    const video = {
      videoId: "fJ9rUzIMcZQ",
      title: "Bohemian Rhapsody (Digital Remaster)",
      artists: [{ name: "Queen" }],
      durationSeconds: 360
    }
    assert.isTrue(Option.isNone(rejection(song, video)))
  })

  it("picks the first that fits, never the song itself", () => {
    const picked = pickMusicVideo(antiHero, [
      candidate({ videoId: "ATVantihero" }),
      candidate({ videoId: "lyrics12345", title: "Anti-Hero (Lyrics)" }),
      candidate({ videoId: "official123" })
    ])
    assert.strictEqual(Option.getOrUndefined(picked)?.videoId, "official123")
  })
})

describe("which videos to try first", () => {
  const journey = new Song({
    videoId: SongId.make("mM3Vmn4pdog"),
    title: "Don't Stop Believin' (2022 Remaster)",
    artists: [{ name: "Journey", id: "UCPKnuPciHDB8qw-wyBVQo9A" }],
    durationSeconds: 250
  })
  const by = { artists: [{ name: "Journey", id: "UCPKnuPciHDB8qw-wyBVQo9A" }] }

  it("tries a title that says it's the video first, one as long as the song last", () => {
    const ranked = rankedCandidates(journey, [
      { ...by, videoId: "officialAud", title: "Don't Stop Believin' (Official Audio)", durationSeconds: 251 },
      { ...by, videoId: "sameLength1", title: "Don't Stop Believin' (2024 Remaster)", durationSeconds: 251 },
      { ...by, videoId: "plainTitle1", title: "Don't Stop Believin'", durationSeconds: 262 },
      { ...by, videoId: "officialVid", title: "Don't Stop Believin' (Official Music Video)", durationSeconds: 270 },
      { ...by, videoId: "lyricVideo1", title: "Don't Stop Believin' (Lyric Video)", durationSeconds: 251 }
    ])
    assert.deepStrictEqual(
      ranked.map((video) => video.videoId),
      ["officialVid", "plainTitle1", "sameLength1"]
    )
  })

  it("ranks by the words, not the case or the brackets", () => {
    const rank = (title: string, durationSeconds = 270) =>
      candidateRank(journey, { ...by, videoId: "someVideo11", title, durationSeconds })
    assert.strictEqual(rank("DON'T STOP BELIEVIN' [VIDEO]"), 3)
    assert.strictEqual(rank("Don't Stop Believin' (Official HD Video - 1981)"), 3)
    assert.strictEqual(rank("Don't Stop Believin'", 250), 1)
  })

  it("turns down audio uploads and visualizers, either spelling", () => {
    for (const title of [
      "Don't Stop Believin' (Audio)",
      "Don't Stop Believin' (Official Audio)",
      "Don't Stop Believin' (Visualizer)",
      "Don't Stop Believin' (Official Visualiser)"
    ]) {
      assert.isTrue(Option.isSome(rejection(journey, { ...by, videoId: "visualizer1", title, durationSeconds: 251 })))
    }
  })
})

describe("telling a still picture from a video", () => {
  it("measures how much two frames differ", () => {
    assert.strictEqual(frameMotion(Uint8Array.from([10, 10, 10, 10]), Uint8Array.from([10, 10, 10, 10])), 0)
    assert.strictEqual(frameMotion(Uint8Array.from([0, 10, 20, 30]), Uint8Array.from([4, 6, 20, 38])), 4)
  })

  it("calls a picture still when few places move: a cover, or a slideshow of stills", () => {
    // The cover the whole way: only compression noise.
    assert.isTrue(isStillPicture([0.2, 0.1, 0.3, 0.2, 0.1, 0.2, 0.3, 0.2, 0.1, 0.2, 0.2, 0.1]))
    // A slideshow: a change caught twice in twelve looks.
    assert.isTrue(isStillPicture([0.2, 14, 0.1, 0.3, 0.2, 0.1, 22, 0.2, 0.3, 0.2, 0.1, 0.2]))
  })

  it("calls a picture moving when most places move, still shots and all", () => {
    assert.isFalse(isStillPicture([6, 12, 0.8, 9, 4, 15, 1.1, 7, 30, 5, 3, 8]))
    // Half the places moving is enough: a slow, moody video.
    assert.isFalse(isStillPicture([3, 0.5, 4, 0.4, 2.5, 0.9, 6, 1, 3, 0.7, 5, 0.2]))
    assert.isFalse(isStillPicture([]))
  })

  it("looks across the video, inside it", () => {
    const times = motionTimes(200)
    assert.strictEqual(times.length, 12)
    assert.strictEqual(times[0], 10)
    assert.strictEqual(times.at(-1), 180)
    assert.isTrue(motionTimes(5).every((at) => at >= 0 && at <= 4))
  })
})

describe("keeping music videos on disk", () => {
  const GB = 1024 ** 3
  it("drops the least recently played first, never a protected one, until under the limit", () => {
    const videos = [
      { videoId: "oldest00001", size: 4 * GB, usedAt: 1 },
      { videoId: "protected01", size: 4 * GB, usedAt: 2 },
      { videoId: "middle00001", size: 4 * GB, usedAt: 3 },
      { videoId: "newest00001", size: 4 * GB, usedAt: 4 }
    ]
    assert.deepStrictEqual(
      videosToEvict(videos, new Set(["protected01"]), 10 * GB).map((video) => video.videoId),
      ["oldest00001", "middle00001"]
    )
    assert.deepStrictEqual(videosToEvict(videos, new Set(), 20 * GB), [])
  })

  it("asks yt-dlp for H.264 pictures no taller than asked", () => {
    assert.strictEqual(videoFormat(720), "bv[vcodec^=avc1][ext=mp4][height<=720]/bv[ext=mp4][height<=720]")
  })
})

describe("kept matches", () => {
  const found: MusicVideo = {
    videoId: antiHero.videoId,
    musicVideoId: SongId.make("b1kbLwvqugk"),
    title: "Anti-Hero (Official Music Video)",
    duration: 310,
    segments: [{ start: 0, end: 201, offset: 12.5 }],
    confidence: 0.9
  }
  it("keeps a found video for good, and looks again for one not found after a week", () => {
    const day = 24 * 60 * 60 * 1000
    assert.isTrue(isCurrent({ version: MATCH_VERSION, madeAt: 0, result: { _tag: "Found", video: found } }, 365 * day))
    assert.isTrue(isCurrent({ version: MATCH_VERSION, madeAt: 0, result: { _tag: "None", reason: "x" } }, 6 * day))
    assert.isFalse(isCurrent({ version: MATCH_VERSION, madeAt: 0, result: { _tag: "None", reason: "x" } }, 8 * day))
    assert.isFalse(isCurrent({ version: 0, madeAt: 0, result: { _tag: "Found", video: found } }, 0))
  })
})

// THE WORKER, with every outside thing faked: the catalog's seed songs, a
// search that knows a few videos, a matcher that lines up some of them, and
// pictures that move but for the stills.

const BOHEMIAN = SongId.make("BSTsnWoslP4")
const JOURNEY = SongId.make("mM3Vmn4pdog")
const LIVIN = SongId.make("YBdyc1WDlBQ")
const BOHEMIAN_VIDEO = "fJ9rUzIMcZQ"
const JOURNEY_VIDEO = "1k8craCGpgs"
const AFRICA = SongId.make("QAo_Ycocl1E")
const AFRICA_VIDEO = "FTQbiNvZqaY"
const JOURNEY_STILL = "hrKa_9Lx5P0"
const BLINDING = SongId.make("J7p4bzqLvCw")
const BLINDING_STILL = "blindStill1"
const STILLS = new Set([JOURNEY_STILL, BLINDING_STILL])
const LINED_UP = new Set([BOHEMIAN_VIDEO, JOURNEY_VIDEO, JOURNEY_STILL, BLINDING_STILL])

const FakeSearch = Layer.succeed(VideoSearch)(
  VideoSearch.of({
    candidates: (song) =>
      Effect.succeed(
        song.videoId === BOHEMIAN
          ? [
              {
                videoId: BOHEMIAN_VIDEO,
                title: "Queen – Bohemian Rhapsody (Official Video Remastered)",
                artists: song.artists,
                durationSeconds: 360
              }
            ]
          : song.videoId === AFRICA
            ? [
                {
                  videoId: AFRICA_VIDEO,
                  title: "Toto - Africa (Official HD Video)",
                  artists: song.artists,
                  durationSeconds: 295
                }
              ]
            : song.videoId === JOURNEY
              ? [
                  {
                    videoId: JOURNEY_VIDEO,
                    title: "Don't Stop Believin'",
                    artists: song.artists,
                    durationSeconds: 262
                  },
                  // Says it's the video, but it's the cover the whole way: tried first, passed over.
                  {
                    videoId: JOURNEY_STILL,
                    title: "Don't Stop Believin' (Official Video)",
                    artists: [{ name: "journey", id: "UCg-wjO6cs7B4VHbTxyyByMQ" }],
                    durationSeconds: 251
                  }
                ]
              : song.videoId === BLINDING
                ? [{ videoId: BLINDING_STILL, title: "Blinding Lights", artists: song.artists, durationSeconds: 202 }]
                : []
      )
  })
)

const FakeAudio = Layer.succeed(AudioStore)(
  AudioStore.of({
    open: (videoId) => Effect.fail(new AudioUnavailableError({ videoId, message: "offline" })),
    ensure: (videoId) => Effect.succeed(`/audio/${videoId}.m4a`),
    isStored: () => Effect.succeed(true),
    markPlayed: () => Effect.void,
    protect: () => Effect.void
  })
)

const FakeMatcher = Layer.succeed(VideoMatcher)(
  VideoMatcher.of({
    motion: (video) =>
      Effect.succeed([...STILLS].some((id) => video === `/videos/${id}.mp4`) ? Array(12).fill(0.3) : Array(12).fill(9)),
    lineUp: (_song, video) =>
      Effect.succeed(
        [...LINED_UP].some((id) => video === `/audio/${id}.m4a`)
          ? {
              videoSeconds: 360.2,
              match: { _tag: "Lined", segments: [{ start: 0, end: 355, offset: 4.21 }], confidence: 0.88, coverage: 1 }
            }
          : {
              videoSeconds: 251,
              match: { _tag: "Unlined", reason: "Only 10% of the song lines up with the video", coverage: 0.1 }
            }
      )
  })
)

/** Downloads take a moment, and are kept in memory. */
const makeFakeVideos = () => {
  const onDisk = new Set<string>()
  let protectedIds: ReadonlyArray<string> = []
  return {
    protectedIds: () => protectedIds,
    onDisk: () => [...onDisk],
    layer: Layer.succeed(VideoStore)(
      VideoStore.of({
        file: (videoId) =>
          Effect.succeed(
            onDisk.has(videoId) ? Option.some({ path: `/videos/${videoId}.mp4`, size: 10 }) : Option.none()
          ),
        ensure: (videoId) =>
          Effect.sleep(Duration.millis(20)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                onDisk.add(videoId)
                return { path: `/videos/${videoId}.mp4`, size: 10 }
              })
            )
          ),
        drop: (videoId) => Effect.sync(() => onDisk.delete(videoId)),
        protect: (videoIds) =>
          Effect.sync(() => {
            protectedIds = videoIds
          })
      })
    )
  }
}

const dataDir = mkdtempSync(join(tmpdir(), "karaoke-videos-test-"))
afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

const fakeVideos = makeFakeVideos()
const WorkerLayer = MusicVideosLive.pipe(
  Layer.provideMerge(Queue.layerMemory),
  Layer.provide(Catalog.makeMemoryLayer(SEED_SONGS)),
  Layer.provide(FakeSearch),
  Layer.provide(FakeAudio),
  Layer.provide(FakeMatcher),
  Layer.provide(fakeVideos.layer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KARAOKE_DATA_DIR: dataDir } }))),
  Layer.provide(NodeServices.layer)
)

/** Asks until the answer isn't "not ready", for at most 5 seconds. */
const settled = (videoId: SongId) =>
  Effect.gen(function* () {
    const videos = yield* MusicVideos
    return yield* videos.get(videoId).pipe(
      Effect.retry({
        while: (error) => error._tag === "MusicVideoNotReady",
        schedule: Schedule.spaced(Duration.millis(25))
      }),
      Effect.timeout(Duration.seconds(5)),
      Effect.exit
    )
  })

layer(WorkerLayer, { excludeTestServices: true })("finding each queued song's music video", (it) => {
  it.effect("finds, lines up and downloads a queued song's video, and protects it", () =>
    Effect.gen(function* () {
      const queue = yield* Queue
      const videos = yield* MusicVideos
      yield* queue.enqueue({ singer: "Freddie", songId: BOHEMIAN })
      const first = yield* Effect.exit(videos.get(BOHEMIAN))
      assert.deepStrictEqual(first, Exit.fail(new MusicVideoNotReady({ videoId: BOHEMIAN })))
      const exit = yield* settled(BOHEMIAN)
      assert.isTrue(Exit.isSuccess(exit))
      if (!Exit.isSuccess(exit)) return
      assert.deepStrictEqual(exit.value, {
        videoId: BOHEMIAN,
        musicVideoId: SongId.make(BOHEMIAN_VIDEO),
        title: "Queen – Bohemian Rhapsody (Official Video Remastered)",
        duration: 360.2,
        segments: [{ start: 0, end: 355, offset: 4.21 }],
        confidence: 0.88
      })
      // Kept by the song, on disk.
      const kept = join(dataDir, "videos", "matches", `${BOHEMIAN}.json`)
      assert.include(
        yield* Effect.promise(() => import("node:fs/promises").then((fs) => fs.readFile(kept, "utf8"))),
        BOHEMIAN_VIDEO
      )
      // A queue change protects it from being dropped.
      yield* queue.enqueue({ singer: "Steve", songId: LIVIN })
      yield* Effect.sleep(Duration.millis(50))
      assert.deepStrictEqual(fakeVideos.protectedIds(), [BOHEMIAN_VIDEO])
    })
  )

  it.effect("says why a song has no video: none found, or none that lines up", () =>
    Effect.gen(function* () {
      const queue = yield* Queue
      yield* queue.enqueue({ singer: "Steve", songId: LIVIN })
      const none = yield* settled(LIVIN)
      assert.deepStrictEqual(
        none,
        Exit.fail(new NoMusicVideo({ videoId: LIVIN, reason: "No official music video found" }))
      )
      // Toto's video is found, but its sound doesn't line up with the song's.
      const africa = yield* settled(AFRICA)
      assert.deepStrictEqual(
        africa,
        Exit.fail(new NoMusicVideo({ videoId: AFRICA, reason: "Only 10% of the song lines up with the video" }))
      )
      // Blinding Lights' only video is its cover over the song.
      const blinding = yield* settled(BLINDING)
      assert.deepStrictEqual(
        blinding,
        Exit.fail(new NoMusicVideo({ videoId: BLINDING, reason: "The only video that lines up is a still picture" }))
      )
      assert.notInclude(fakeVideos.onDisk(), BLINDING_STILL)
    })
  )

  it.effect("passes over a still picture for the next video that moves", () =>
    Effect.gen(function* () {
      const found = yield* settled(JOURNEY)
      assert.isTrue(Exit.isSuccess(found))
      if (Exit.isSuccess(found)) assert.strictEqual(found.value.musicVideoId, JOURNEY_VIDEO)
      // The still was downloaded to be looked at, then dropped.
      assert.notInclude(fakeVideos.onDisk(), JOURNEY_STILL)
      assert.include(fakeVideos.onDisk(), JOURNEY_VIDEO)
    })
  )
})

// THE ENDPOINT, with a fake `MusicVideos`.

const READY_VIDEO: MusicVideo = {
  videoId: BOHEMIAN,
  musicVideoId: SongId.make(BOHEMIAN_VIDEO),
  title: "Bohemian Rhapsody (Official Video)",
  duration: 360,
  segments: [
    { start: 0, end: 120, offset: 4.2 },
    { start: 120, end: 355, offset: 14.2 }
  ],
  confidence: 0.82
}

const FakeMusicVideos = Layer.succeed(MusicVideos)(
  MusicVideos.of({
    get: (videoId) =>
      videoId === BOHEMIAN
        ? Effect.succeed(READY_VIDEO)
        : videoId === JOURNEY
          ? Effect.fail(new MusicVideoNotReady({ videoId }))
          : Effect.fail(new NoMusicVideo({ videoId, reason: "No official music video found" }))
  })
)

const ApiLayer = KaraokeHandlers.pipe(
  Layer.provide(KaraokePrep.layerNone),
  Layer.provide(KeyShifts.layerNone),
  Layer.provide(FakeMusicVideos),
  Layer.provideMerge(NodeHttpServer.layerHttpServices)
)
const makeClient = HttpApiTest.groups(Api, ["karaoke"])

layer(ApiLayer)("GET /karaoke/:videoId/video", (it) => {
  it.effect("answers the song's music video, lined up", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      assert.deepStrictEqual(yield* client.karaoke.musicVideo({ params: { videoId: BOHEMIAN } }), READY_VIDEO)
    })
  )

  it.effect("says when it's still being found, and when there is none", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const notReady = yield* Effect.flip(client.karaoke.musicVideo({ params: { videoId: JOURNEY } }))
      assert.strictEqual(notReady._tag, "MusicVideoNotReady")
      const none = yield* Effect.flip(client.karaoke.musicVideo({ params: { videoId: LIVIN } }))
      assert.strictEqual(none._tag, "NoMusicVideo")
      if (none._tag === "NoMusicVideo") assert.strictEqual(none.reason, "No official music video found")
    })
  )

  it.effect("answers that this server looks for none, without the worker", () =>
    Effect.gen(function* () {
      const videos = yield* MusicVideos
      const none = yield* Effect.flip(videos.get(BOHEMIAN))
      assert.strictEqual(none._tag, "NoMusicVideo")
    }).pipe(Effect.provide(MusicVideos.layerNone))
  )
})

// THE PICTURE, from a fake store holding one file.

const videoDir = mkdtempSync(join(tmpdir(), "karaoke-video-route-test-"))
afterAll(() => rmSync(videoDir, { recursive: true, force: true }))
const videoBytes = Uint8Array.from({ length: 64 }, (_, index) => index)
const videoPath = join(videoDir, `${BOHEMIAN_VIDEO}.mp4`)
writeFileSync(videoPath, videoBytes)

const OneVideo = Layer.succeed(VideoStore)(
  VideoStore.of({
    file: (videoId) =>
      Effect.succeed(
        videoId === BOHEMIAN_VIDEO ? Option.some({ path: videoPath, size: videoBytes.length }) : Option.none()
      ),
    ensure: (videoId) => Effect.fail(new VideoUnavailable({ videoId, message: "offline" })),
    drop: () => Effect.void,
    protect: () => Effect.void
  })
)

const RouteLayer = HttpRouter.serve(VideoRoutes, { disableLogger: true }).pipe(
  Layer.provide(OneVideo),
  Layer.provideMerge(NodeHttpServer.layerTest)
)

const get = (path: string, range?: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.get(path)
    const response = yield* client.execute(
      range === undefined ? request : HttpClientRequest.setHeader(request, "range", range)
    )
    return { status: response.status, headers: response.headers, body: new Uint8Array(yield* response.arrayBuffer) }
  })

layer(RouteLayer)("GET /video/:musicVideoId", (it) => {
  it.effect("serves a downloaded video whole, as video/mp4 with ranges", () =>
    Effect.gen(function* () {
      const response = yield* get(`/video/${BOHEMIAN_VIDEO}`)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers["content-type"], "video/mp4")
      assert.strictEqual(response.headers["accept-ranges"], "bytes")
      assert.deepStrictEqual([...response.body], [...videoBytes])
    })
  )

  it.effect("serves a byte range as 206, and 416 past the end", () =>
    Effect.gen(function* () {
      const part = yield* get(`/video/${BOHEMIAN_VIDEO}`, "bytes=8-11")
      assert.strictEqual(part.status, 206)
      assert.strictEqual(part.headers["content-range"], "bytes 8-11/64")
      assert.deepStrictEqual([...part.body], [8, 9, 10, 11])
      const past = yield* get(`/video/${BOHEMIAN_VIDEO}`, "bytes=100-")
      assert.strictEqual(past.status, 416)
    })
  )

  it.effect("answers 404 for a video not downloaded, and 400 for a bad id", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* get("/video/notDownloaded1")).status, 404)
      assert.strictEqual((yield* get("/video/bad")).status, 400)
    })
  )
})

describe("the catalog's swapped music videos", () => {
  it("offers the video the catalog swapped for the song after the ones found, once", () => {
    rememberSwap("ATVswapped1", { videoId: "swappedVid1", title: "Song (Official Video)" })
    const song = new Song({ videoId: SongId.make("ATVswapped1"), title: "Song", artists: [{ name: "Band" }] })
    const found = [candidate({ videoId: "foundVideo1" })]
    assert.deepStrictEqual(
      withSwapped(song, found).map((video) => video.videoId),
      ["foundVideo1", "swappedVid1"]
    )
    assert.deepStrictEqual(
      withSwapped(song, [candidate({ videoId: "swappedVid1" })]).map((video) => video.videoId),
      ["swappedVid1"]
    )
    assert.deepStrictEqual(withSwapped(antiHero, found), found)
  })
})
