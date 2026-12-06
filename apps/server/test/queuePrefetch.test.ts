import { assert, describe, it } from "@effect/vitest"
import { QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
import { DateTime, Effect, Layer, Option } from "effect"
import { AudioStore } from "../src/audio/audioStore.ts"
import { type PlanSource, Prefetcher, type PrefetchJob } from "../src/audio/prefetch.ts"
import { QueuePrefetchLive, queueVideoIds, videoIdOf } from "../src/audio/queuePrefetch.ts"
import { Queue } from "../src/Queue.ts"
import { Songs } from "../src/Songs.ts"

const song = (id: string, trackUrl?: string) =>
  new Song({ id: SongId.make(id), title: "t", artist: "a", durationSeconds: 1, ...(trackUrl ? { trackUrl } : {}) })

describe("video ids", () => {
  it("uses a song id that is a video id", () => {
    assert.deepStrictEqual(videoIdOf(song("dQw4w9WgXcQ")), Option.some("dQw4w9WgXcQ"))
  })

  it("reads the video id from a YouTube trackUrl", () => {
    const uuid = "6f1c1f0e-6a7e-4f43-9f3e-2b6f2f0f8a11"
    assert.deepStrictEqual(
      videoIdOf(song(uuid, "https://music.youtube.com/watch?v=FTQbiNvZqaY")),
      Option.some("FTQbiNvZqaY")
    )
    assert.deepStrictEqual(videoIdOf(song(uuid, "https://youtu.be/FTQbiNvZqaY")), Option.some("FTQbiNvZqaY"))
    assert.deepStrictEqual(videoIdOf(song(uuid, "https://example.com/watch?v=FTQbiNvZqaY")), Option.none())
    assert.deepStrictEqual(videoIdOf(song(uuid, "not a url")), Option.none())
    assert.deepStrictEqual(videoIdOf(song(uuid)), Option.none())
  })

  it("lists the queue's video ids in order, each once", () =>
    Effect.gen(function* () {
      const queuedAt = yield* DateTime.now
      const entry = (id: string, s: Song) =>
        new QueueEntry({ id: QueueEntryId.make(id), singer: "s", song: s, queuedAt })
      const ids = queueVideoIds([
        entry("1", song("aaaaaaaaaaa")),
        entry("2", song("6f1c1f0e-6a7e-4f43-9f3e-2b6f2f0f8a11")),
        entry("3", song("bbbbbbbbbbb")),
        entry("4", song("aaaaaaaaaaa"))
      ])
      assert.deepStrictEqual(ids, ["aaaaaaaaaaa", "bbbbbbbbbbb"])
    }).pipe(Effect.runSync))
})

describe("QueuePrefetchLive", () => {
  it.effect("plans downloads and protects the queue's songs whenever it changes", () =>
    Effect.gen(function* () {
      const plans: Array<[PlanSource, ReadonlyArray<PrefetchJob>]> = []
      const protectedIds: Array<ReadonlyArray<string>> = []
      const FakeAudio = Layer.mergeAll(
        Layer.succeed(Prefetcher)(
          Prefetcher.of({ plan: (source, jobs) => Effect.sync(() => void plans.push([source, jobs])) })
        ),
        Layer.succeed(AudioStore)(
          AudioStore.of({
            open: () => Effect.die("unused"),
            ensure: () => Effect.void,
            isStored: () => Effect.succeed(false),
            markPlayed: () => Effect.void,
            protect: (_owner, ids) => Effect.sync(() => void protectedIds.push(ids))
          })
        )
      )
      const Services = Queue.layerMemory.pipe(Layer.provideMerge(Songs.layerMemory))
      const TestLayer = Layer.merge(QueuePrefetchLive, Services).pipe(
        Layer.provide(FakeAudio),
        Layer.provideMerge(Services)
      )

      yield* Effect.gen(function* () {
        const songs = yield* Songs
        const queue = yield* Queue
        const first = yield* songs.create({
          title: "Africa",
          artist: "Toto",
          durationSeconds: 295,
          trackUrl: "https://music.youtube.com/watch?v=FTQbiNvZqaY"
        })
        const second = yield* songs.create({
          title: "Hello",
          artist: "Adele",
          durationSeconds: 295,
          trackUrl: "https://music.youtube.com/watch?v=YQHsXMglC9A"
        })
        yield* queue.enqueue({ singer: "Jed", songId: first.id })
        yield* queue.enqueue({ singer: "Josh", songId: second.id })
        yield* queue.next
        // Let the subscriber fiber catch up.
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow
      }).pipe(Effect.provide(TestLayer))

      const last = plans.at(-1)
      assert.isDefined(last)
      assert.strictEqual(last[0], "Queue:room")
      assert.deepStrictEqual(last[1], [{ videoId: "YQHsXMglC9A", kind: "Download", priority: 0 }])
      assert.deepStrictEqual(
        plans.map(([, jobs]) => jobs.map((job) => job.videoId)),
        [[], ["FTQbiNvZqaY"], ["FTQbiNvZqaY", "YQHsXMglC9A"], ["YQHsXMglC9A"]]
      )
      assert.deepStrictEqual(protectedIds.at(-1), ["YQHsXMglC9A"])
    })
  )
})
