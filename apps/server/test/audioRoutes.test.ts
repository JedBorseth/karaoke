import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import { Loudness as LoudnessSchema } from "@karaoke/api"
import { Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http"
import { afterAll } from "vitest"
import { Loudness, LoudnessError } from "../src/analysis/loudness.ts"
import { AudioUnavailableError } from "../src/audio/audio.ts"
import { AudioStore, type SongSource } from "../src/audio/audioStore.ts"
import { AudioRoutes, requestedBytes } from "../src/audio/routes.ts"
import { SongDownload } from "../src/audio/songDownload.ts"

describe("requestedBytes", () => {
  const SIZE = 100
  const range = (start: number, end: number) => Option.some(Option.some({ start, end }))
  const unsatisfiable = Option.some(Option.none())

  it("sends the whole file without a usable Range header", () => {
    assert.deepStrictEqual(requestedBytes(undefined, SIZE), Option.none())
    assert.deepStrictEqual(requestedBytes("bytes=-", SIZE), Option.none())
    assert.deepStrictEqual(requestedBytes("items=0-1", SIZE), Option.none())
    // Multiple ranges aren't supported; the whole file is a valid answer.
    assert.deepStrictEqual(requestedBytes("bytes=0-1,5-6", SIZE), Option.none())
  })

  it("reads closed, open-ended and suffix ranges", () => {
    assert.deepStrictEqual(requestedBytes("bytes=0-9", SIZE), range(0, 9))
    assert.deepStrictEqual(requestedBytes("bytes=10-", SIZE), range(10, 99))
    assert.deepStrictEqual(requestedBytes("bytes=-10", SIZE), range(90, 99))
  })

  it("clamps ranges that run past the end", () => {
    assert.deepStrictEqual(requestedBytes("bytes=90-500", SIZE), range(90, 99))
    assert.deepStrictEqual(requestedBytes("bytes=-500", SIZE), range(0, 99))
  })

  it("rejects ranges that start past the end or run backwards", () => {
    assert.deepStrictEqual(requestedBytes("bytes=100-", SIZE), unsatisfiable)
    assert.deepStrictEqual(requestedBytes("bytes=5-4", SIZE), unsatisfiable)
    assert.deepStrictEqual(requestedBytes("bytes=-0", SIZE), unsatisfiable)
  })
})

// A real Node server on an ephemeral port, serving `/audio/:videoId` from a
// fake store: one song on disk, one still downloading, one yt-dlp can't find.
const directory = mkdtempSync(join(tmpdir(), "karaoke-audio-test-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
const storedPath = join(directory, "storedSong1.m4a")
const storedBytes = Uint8Array.from({ length: 100 }, (_, index) => index)
writeFileSync(storedPath, storedBytes)

const download = new SongDownload(10)
download.append(Uint8Array.from([0, 1, 2, 3, 4]))

const FakeStore = Layer.succeed(AudioStore)(
  AudioStore.of({
    open: (videoId) => {
      switch (videoId) {
        case "storedSong1":
          return Effect.succeed<SongSource>({ _tag: "Stored", path: storedPath, size: storedBytes.length })
        case "downloading":
          return Effect.succeed<SongSource>({ _tag: "Downloading", download })
        default:
          return Effect.fail(new AudioUnavailableError({ videoId, message: "yt-dlp is not installed" }))
      }
    },
    ensure: (videoId) => {
      switch (videoId) {
        case "storedSong1":
          return Effect.succeed(storedPath)
        case "unreadable1":
          return Effect.succeed("/tmp/unreadable.m4a")
        default:
          return Effect.fail(new AudioUnavailableError({ videoId, message: "yt-dlp is not installed" }))
      }
    },
    isStored: () => Effect.succeed(false),
    markPlayed: () => Effect.void,
    protect: () => Effect.void
  })
)

const FakeLoudness = Layer.succeed(Loudness)(
  Loudness.of({
    measure: (file) =>
      file === storedPath
        ? Effect.succeed({ integratedLufs: -17.4, truePeakDbtp: -2.3, gainDb: 1.3 })
        : Effect.fail(new LoudnessError({ message: "ffmpeg is not installed" }))
  })
)

const ServerLayer = HttpRouter.serve(AudioRoutes, { disableLogger: true }).pipe(
  Layer.provide(FakeStore),
  Layer.provide(FakeLoudness),
  Layer.provideMerge(NodeHttpServer.layerTest)
)

const get = (path: string, range?: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.get(path)
    const response = yield* client.execute(
      range === undefined ? request : HttpClientRequest.setHeader(request, "range", range)
    )
    const body = new Uint8Array(yield* response.arrayBuffer)
    return { status: response.status, headers: response.headers, body }
  })

layer(ServerLayer)("GET /audio/:videoId", (it) => {
  it.effect("serves a stored song whole, with range support advertised", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/storedSong1")
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers["accept-ranges"], "bytes")
      assert.strictEqual(response.headers["content-type"], "audio/mp4")
      assert.include(response.headers["cache-control"] ?? "", "immutable")
      assert.deepStrictEqual([...response.body], [...storedBytes])
    })
  )

  it.effect("serves a byte range of a stored song as 206", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/storedSong1", "bytes=10-19")
      assert.strictEqual(response.status, 206)
      assert.strictEqual(response.headers["content-range"], "bytes 10-19/100")
      assert.deepStrictEqual([...response.body], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    })
  )

  it.effect("answers 416 for a range past the end", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/storedSong1", "bytes=500-")
      assert.strictEqual(response.status, 416)
      assert.strictEqual(response.headers["content-range"], "bytes */100")
    })
  )

  it.effect("streams bytes of a song that is still downloading", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/downloading", "bytes=1-3")
      assert.strictEqual(response.status, 206)
      assert.strictEqual(response.headers["content-range"], "bytes 1-3/10")
      assert.deepStrictEqual([...response.body], [1, 2, 3])
    })
  )

  it.effect("rejects ids that aren't YouTube video ids", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/bad")
      assert.strictEqual(response.status, 400)
    })
  )

  it.effect("answers 502 with the reason when the audio can't be had", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/missingSong")
      assert.strictEqual(response.status, 502)
      assert.include(new TextDecoder().decode(response.body), "yt-dlp is not installed")
    })
  )
})

layer(ServerLayer)("GET /audio/:videoId/loudness", (it) => {
  it.effect("returns the measured loudness as JSON, cached immutably", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/storedSong1/loudness")
      assert.strictEqual(response.status, 200)
      assert.include(response.headers["content-type"] ?? "", "application/json")
      assert.include(response.headers["cache-control"] ?? "", "immutable")
      const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(LoudnessSchema))(
        new TextDecoder().decode(response.body)
      )
      assert.deepStrictEqual(decoded, { integratedLufs: -17.4, truePeakDbtp: -2.3, gainDb: 1.3 })
    })
  )

  it.effect("rejects ids that aren't YouTube video ids", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/bad/loudness")
      assert.strictEqual(response.status, 400)
    })
  )

  it.effect("answers 502 when the audio cannot be downloaded", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/missingSong/loudness")
      assert.strictEqual(response.status, 502)
      assert.include(new TextDecoder().decode(response.body), "yt-dlp is not installed")
    })
  )

  it.effect("answers 502 when ffmpeg cannot measure the file", () =>
    Effect.gen(function* () {
      const response = yield* get("/audio/unreadable1/loudness")
      assert.strictEqual(response.status, 502)
      assert.include(new TextDecoder().decode(response.body), "ffmpeg is not installed")
    })
  )
})
