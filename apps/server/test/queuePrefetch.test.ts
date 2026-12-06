import { assert, describe, it } from "@effect/vitest"
import { QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
import { DateTime, Effect, Layer, Option } from "effect"
import { AudioStore } from "../src/audio/audioStore.ts"
import { type PlanSource, Prefetcher, type PrefetchJob } from "../src/audio/prefetch.ts"
import { QueuePrefetchLive, queueVideoIds, videoIdOf } from "../src/audio/queuePrefetch.ts"
import { Catalog } from "../src/catalog/index.ts"
import { Queue } from "../src/Queue.ts"

const song = (videoId: string) =>
  new Song({ videoId: SongId.make(videoId), title: "t", artists: [{ name: "a" }], durationSeconds: 1 })

describe("video ids", () => {
  it("reads the song's videoId when valid", () => {
    assert.deepStrictEqual(videoIdOf(song("dQw4w9WgXcQ")), Option.some("dQw4w9WgXcQ"))
  })

  it("lists the queue's video ids in order, each once", () =>
    Effect.gen(function* () {
      const queuedAt = yield* DateTime.now
      const entry = (id: string, s: Song) =>
        new QueueEntry({ id: QueueEntryId.make(id), singer: "s", song: s, queuedAt })
      const ids = queueVideoIds([
        entry("1", song("aaaaaaaaaaa")),
        entry("2", song("bbbbbbbbbbb")),
        entry("3", song("aaaaaaaaaaa"))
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
            ensure: () => Effect.succeed(""),
            isStored: () => Effect.succeed(false),
            markPlayed: () => Effect.void,
            protect: (_owner, ids) => Effect.sync(() => void protectedIds.push(ids))
          })
        )
      )
      const first = new Song({
        videoId: SongId.make("FTQbiNvZqaY"),
        title: "Africa",
        artists: [{ name: "Toto" }],
        durationSeconds: 295
      })
      const second = new Song({
        videoId: SongId.make("YQHsXMglC9A"),
        title: "Hello",
        artists: [{ name: "Adele" }],
        durationSeconds: 295
      })
      const Services = Queue.layerMemory.pipe(Layer.provideMerge(Catalog.makeMemoryLayer([first, second])))
      const TestLayer = Layer.merge(QueuePrefetchLive, Services).pipe(
        Layer.provide(FakeAudio),
        Layer.provideMerge(Services)
      )

      yield* Effect.gen(function* () {
        const queue = yield* Queue
        yield* queue.enqueue({ singer: "Jed", songId: first.videoId })
        yield* queue.enqueue({ singer: "Josh", songId: second.videoId })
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
