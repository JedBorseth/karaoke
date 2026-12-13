import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import { Api, type PrepStatus, SongId } from "@karaoke/api"
import { ConfigProvider, Context, Duration, Effect, Layer, Option, Stream, SubscriptionRef } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { afterAll } from "vitest"
import { AudioUnavailableError } from "../src/audio/audio.ts"
import { AudioStore } from "../src/audio/audioStore.ts"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { ApiRoutes, QueueHandlers } from "../src/http.ts"
import type { SongChart } from "../src/karaoke/chart.ts"
import { ChartLyrics } from "../src/karaoke/charts.ts"
import { HandCharts } from "../src/karaoke/handCharts.ts"
import { KaraokeJobs } from "../src/karaoke/jobs.ts"
import { KeyShifts } from "../src/karaoke/keyService.ts"
import { KaraokeHandlers } from "../src/karaoke/routes.ts"
import { KaraokePrep, KaraokePrepLive } from "../src/karaoke/service.ts"
import { withPrep } from "../src/karaoke/status.ts"
import { Party } from "../src/party/Party.ts"
import { Queue } from "../src/Queue.ts"
import { Session } from "../src/session/Session.ts"
import type { ShowAnalysis } from "../src/show/analysis.ts"
import { composeShow } from "../src/show/compose.ts"
import { MusicVideos } from "../src/video/service.ts"

const READY = SongId.make("BSTsnWoslP4")
const SEPARATING = SongId.make("mM3Vmn4pdog")

// A ready track on disk: 100 bytes of instrumental, 40 of vocals.
const directory = mkdtempSync(join(tmpdir(), "karaoke-api-test-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
const instrumental = Uint8Array.from({ length: 100 }, (_, index) => index)
const vocals = Uint8Array.from({ length: 40 }, (_, index) => 200 - index)
writeFileSync(join(directory, "instrumental.m4a"), instrumental)
writeFileSync(join(directory, "vocals.m4a"), vocals)

/** The ready song's chart: two notes under one line. */
const readyChart: SongChart = {
  tuning: 0.1,
  low: 57.1,
  high: 60.1,
  notes: [
    { startSeconds: 1, endSeconds: 1.5, midi: 57.1 },
    { startSeconds: 1.5, endSeconds: 2.4, midi: 60.1 }
  ],
  lines: [
    {
      startSeconds: 1,
      endSeconds: 2.4,
      words: [
        { startSeconds: 1, endSeconds: 1.5, text: "Hello" },
        { startSeconds: 1.5, endSeconds: 2.4, text: "world" }
      ],
      firstNote: 0,
      noteCount: 2
    }
  ]
}

/** The ready song's show analysis: four seconds, a beat every half second, two kicks. */
const readyAnalysis: ShowAnalysis = {
  duration: 4,
  beats: [0.5, 1, 1.5, 2, 2.5, 3, 3.5],
  downbeats: [0.5, 2.5],
  frameRate: 2,
  envelopes: {
    mix: "AICAgICAgIA=",
    drums: "AICAgICAgIA=",
    kick: "AP8A/wD/AP8=",
    snare: "AAAAAAAAAAA=",
    hat: "AAAAAAAAAAA=",
    bass: "AEBAQEBAQEA=",
    other: "AEBAQEBAQEA=",
    vocals: "AAD//wAAAAA=",
    brightness: "gICAgICAgIA="
  },
  chromaRate: 1,
  chroma: "/wAAAAAAAAAAAAAA/wAAAAAAAAAAAAAA/wAAAAAAAAAAAAAA/wAAAAAAAAAAAAAA",
  hits: [
    { at: 0.5, kind: "Kick", strength: 1 },
    { at: 2.5, kind: "Kick", strength: 0.8 }
  ]
}

/** The prep statuses a test sets. */
class FakeStatuses extends Context.Service<
  FakeStatuses,
  SubscriptionRef.SubscriptionRef<ReadonlyMap<string, PrepStatus>>
>()("test/FakeStatuses") {}

const FakeStatusesLayer = Layer.effect(FakeStatuses)(
  SubscriptionRef.make<ReadonlyMap<string, PrepStatus>>(
    new Map<string, PrepStatus>([
      [READY, { _tag: "Ready" }],
      [SEPARATING, { _tag: "Separating", progress: 0.4 }]
    ])
  )
)

/** Separation as a test drives it: the statuses it sets, and the one ready track above. */
const FakePrepLayer = Layer.effect(KaraokePrep)(
  Effect.gen(function* () {
    const statuses = yield* FakeStatuses
    return KaraokePrep.of({
      statuses: SubscriptionRef.changes(statuses),
      annotate: (entries) => Effect.map(SubscriptionRef.get(statuses), (now) => withPrep(entries, now)),
      afterDownload: () => Effect.void,
      downloadFailed: () => Effect.void,
      file: (videoId, part) =>
        Effect.succeed(
          videoId === READY
            ? Option.some({
                path: join(directory, `${part}.m4a`),
                size: (part === "instrumental" ? instrumental : vocals).length
              })
            : Option.none()
        ),
      chart: (videoId) => Effect.succeed(videoId === READY ? Option.some(readyChart) : Option.none()),
      show: (videoId) =>
        Effect.succeed(
          videoId === READY ? Option.some(composeShow(videoId, readyAnalysis, readyChart.lines)) : Option.none()
        )
    })
  })
)

const makeClient = HttpApiTest.groups(Api, ["karaoke", "queue"])

const TestLayer = Layer.mergeAll(QueueHandlers, KaraokeHandlers).pipe(
  Layer.provide(Session.layer),
  Layer.provide(Queue.layerMemory),
  Layer.provide(Party.layerOff),
  Layer.provide(Catalog.makeMemoryLayer(SEED_SONGS)),
  Layer.provide(FakePrepLayer),
  Layer.provide(KeyShifts.layerNone),
  Layer.provide(MusicVideos.layerNone),
  Layer.provideMerge(FakeStatusesLayer),
  // Node's platform, so tracks are served from real files.
  Layer.provideMerge(NodeHttpServer.layerHttpServices)
)

const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => [...chunks.flatMap((chunk) => [...chunk])]))

layer(TestLayer)("GET /karaoke/:videoId/{instrumental,vocals}.m4a", (it) => {
  it.effect("serves a ready track's instrumental and vocals whole", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const whole = yield* client.karaoke.instrumental({ params: { videoId: READY }, headers: {} })
      assert.deepStrictEqual(yield* collect(whole), [...instrumental])
      const [body, response] = yield* client.karaoke.vocals({
        params: { videoId: READY },
        headers: {},
        responseMode: "decoded-and-response"
      })
      assert.deepStrictEqual(yield* collect(body), [...vocals])
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers["content-type"], "audio/mp4")
      assert.strictEqual(response.headers["accept-ranges"], "bytes")
    })
  )

  it.effect("serves byte ranges, and 416 past the end", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const partial = yield* client.karaoke.instrumental({
        params: { videoId: READY },
        headers: { range: "bytes=10-19" },
        responseMode: "response-only"
      })
      assert.strictEqual(partial.status, 206)
      assert.strictEqual(partial.headers["content-range"], "bytes 10-19/100")
      assert.deepStrictEqual([...new Uint8Array(yield* partial.arrayBuffer)], [...instrumental.slice(10, 20)])

      const suffix = yield* client.karaoke.vocals({
        params: { videoId: READY },
        headers: { range: "bytes=-5" },
        responseMode: "response-only"
      })
      assert.strictEqual(suffix.status, 206)
      assert.deepStrictEqual([...new Uint8Array(yield* suffix.arrayBuffer)], [...vocals.slice(35)])

      const past = yield* client.karaoke.vocals({
        params: { videoId: READY },
        headers: { range: "bytes=500-" },
        responseMode: "response-only"
      })
      assert.strictEqual(past.status, 416)
      assert.strictEqual(past.headers["content-range"], "bytes */40")
    })
  )

  it.effect("answers KaraokeTrackNotReady (404) until the track is ready", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const error = yield* Effect.flip(client.karaoke.instrumental({ params: { videoId: SEPARATING }, headers: {} }))
      assert.strictEqual(error._tag, "KaraokeTrackNotReady")
      const response = yield* client.karaoke.vocals({
        params: { videoId: SEPARATING },
        headers: {},
        responseMode: "response-only"
      })
      assert.strictEqual(response.status, 404)
    })
  )
})

layer(TestLayer)("GET /karaoke/:videoId/chart", (it) => {
  it.effect("answers a ready song's chart in its own key", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const chart = yield* client.karaoke.chart({ params: { videoId: READY }, query: {} })
      assert.deepStrictEqual(chart, { videoId: READY, keyShift: 0, ...readyChart })
    })
  )

  it.effect("moves the notes and the range by keyShift, and nothing else", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const down = yield* client.karaoke.chart({ params: { videoId: READY }, query: { keyShift: -3 } })
      assert.strictEqual(down.keyShift, -3)
      assert.deepStrictEqual(
        down.notes.map((note) => note.midi),
        [54.1, 57.1]
      )
      assert.closeTo(down.low, 54.1, 1e-9)
      assert.closeTo(down.high, 57.1, 1e-9)
      assert.strictEqual(down.tuning, readyChart.tuning)
      assert.deepStrictEqual(down.lines, readyChart.lines)
      assert.deepStrictEqual(
        down.notes.map((note) => [note.startSeconds, note.endSeconds]),
        readyChart.notes.map((note) => [note.startSeconds, note.endSeconds])
      )
      const up = yield* client.karaoke.chart({ params: { videoId: READY }, query: { keyShift: 6 } })
      assert.closeTo(up.notes[0]?.midi ?? 0, 63.1, 1e-9)
    })
  )

  it.effect("answers KaraokeTrackNotReady (404) until the song is ready", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const error = yield* Effect.flip(client.karaoke.chart({ params: { videoId: SEPARATING }, query: {} }))
      assert.strictEqual(error._tag, "KaraokeTrackNotReady")
    })
  )
})

layer(TestLayer)("GET /karaoke/:videoId/show", (it) => {
  it.effect("answers a ready song's show: its analysis, with sections end to end", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const show = yield* client.karaoke.show({ params: { videoId: READY } })
      assert.strictEqual(show.videoId, READY)
      assert.deepStrictEqual(show.beats, readyAnalysis.beats)
      assert.deepStrictEqual(show.hits, readyAnalysis.hits)
      assert.deepStrictEqual(show.envelopes, readyAnalysis.envelopes)
      assert.strictEqual(show.tempo, 120)
      assert.strictEqual(show.sections[0]?.start, 0)
      assert.strictEqual(show.sections.at(-1)?.end, 4)
    })
  )

  it.effect("answers ShowNotReady (404) until the song has a show", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const error = yield* Effect.flip(client.karaoke.show({ params: { videoId: SEPARATING } }))
      assert.strictEqual(error._tag, "ShowNotReady")
    })
  )
})

describe("GET /karaoke/:videoId/chart?keyShift", () => {
  // The in-process API routes (no separation: every chart is 404), as a URL is typed.
  const app = HttpRouter.toWebHandler(ApiRoutes.pipe(Layer.provide(NodeHttpServer.layerHttpServices)))
  afterAll(() => app.dispose())
  const status = (query: string) =>
    Effect.promise(() => app.handler(new Request(`http://localhost/karaoke/${READY}/chart${query}`))).pipe(
      Effect.map((response) => response.status)
    )

  it.effect("takes whole semitones up to half an octave either way", () =>
    Effect.gen(function* () {
      for (const query of ["", "?keyShift=0", "?keyShift=-6", "?keyShift=6", "?keyShift=2"]) {
        assert.strictEqual(yield* status(query), 404, query)
      }
    })
  )

  it.effect("turns away a shift past half an octave, or not whole", () =>
    Effect.gen(function* () {
      for (const query of ["?keyShift=7", "?keyShift=-7", "?keyShift=1.5", "?keyShift=up"]) {
        assert.strictEqual(yield* status(query), 400, query)
      }
    })
  )
})

layer(TestLayer)("queue with prep status", (it) => {
  it.effect("lists each entry with its song's prep status", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      yield* client.queue.enqueue({ payload: { singer: "Freddie", songId: READY } })
      yield* client.queue.enqueue({ payload: { singer: "Steve", songId: SEPARATING } })
      yield* client.queue.enqueue({ payload: { singer: "Jon", songId: SongId.make("YBdyc1WDlBQ") } })
      const queue = yield* client.queue.list()
      assert.deepStrictEqual(
        queue.map((entry) => entry.prep),
        [{ _tag: "Ready" }, { _tag: "Separating", progress: 0.4 }, undefined]
      )
    })
  )

  it.effect("pushes the queue again when a song's prep status changes", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const events = yield* client.queue.events()
      const statuses = yield* FakeStatuses
      const progress = yield* events.pipe(
        Stream.map((state) => state.entries.find((entry) => entry.song.videoId === SEPARATING)?.prep),
        Stream.tap((prep) =>
          prep?._tag === "Separating" && prep.progress === 0.4
            ? SubscriptionRef.update(
                statuses,
                (current) => new Map([...current, [SEPARATING, { _tag: "Separating", progress: 0.8 } as const]])
              )
            : Effect.void
        ),
        Stream.take(2),
        Stream.runCollect
      )
      assert.deepStrictEqual(progress, [
        { _tag: "Separating", progress: 0.4 },
        { _tag: "Separating", progress: 0.8 }
      ])
    })
  )
})

layer(TestLayer)("a singer's turn", (it) => {
  it.effect("waits until their song's backing track is ready", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const statuses = yield* FakeStatuses
      yield* client.queue.enqueue({ payload: { singer: "Steve", songId: SEPARATING } })
      const events = yield* client.queue.events()
      const stages = yield* events.pipe(
        Stream.map((state) => state.session.stage._tag),
        // Still separating: nobody is called up. Then the track is ready.
        Stream.tap((stage) =>
          stage === "Idle"
            ? SubscriptionRef.update(
                statuses,
                (current) => new Map([...current, [SEPARATING, { _tag: "Ready" } as const]])
              )
            : Effect.void
        ),
        Stream.takeUntil((stage) => stage === "CountIn"),
        Stream.runCollect,
        Effect.timeout(Duration.seconds(5))
      )
      assert.strictEqual(stages[0], "Idle")
      assert.strictEqual(stages[stages.length - 1], "CountIn")
    })
  )
})

describe("KaraokePrepLive", () => {
  it.effect("says clearly that there is no separation model, and serves no tracks", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-prep-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const NoAudio = Layer.succeed(AudioStore)(
        AudioStore.of({
          open: (videoId) => Effect.fail(new AudioUnavailableError({ videoId, message: "offline" })),
          ensure: (videoId) => Effect.fail(new AudioUnavailableError({ videoId, message: "offline" })),
          isStored: () => Effect.succeed(false),
          markPlayed: () => Effect.void,
          protect: () => Effect.void
        })
      )
      const PrepLayer = KaraokePrepLive.pipe(
        Layer.provideMerge(Queue.layerMemory),
        Layer.provide(Catalog.makeMemoryLayer(SEED_SONGS)),
        Layer.provide(NoAudio),
        Layer.provide(ChartLyrics.layerNone),
        Layer.provide(HandCharts.layerNone),
        Layer.provide(KaraokeJobs.layer),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KARAOKE_DATA_DIR: dataDir, KARAOKE_DEVICE: "cpu" } }))
        ),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function* () {
        const queue = yield* Queue
        const prep = yield* KaraokePrep
        yield* queue.enqueue({ singer: "Freddie", songId: READY })
        const status = yield* prep.statuses.pipe(
          Stream.map((statuses) => statuses.get(READY)),
          Stream.filter((s) => s?._tag === "Unavailable"),
          Stream.runHead,
          Effect.timeout(Duration.seconds(5))
        )
        assert.isTrue(Option.isSome(status))
        if (Option.isSome(status) && status.value?._tag === "Unavailable") {
          assert.include(status.value.message, "export-karaoke-model.sh")
        }
        assert.isTrue(Option.isNone(yield* prep.file(READY, "instrumental")))
        assert.isTrue(Option.isNone(yield* prep.chart(READY)))
      }).pipe(Effect.provide(PrepLayer))
    })
  )
})
