import type { QueueEntry, Song } from "@karaoke/api"
import { Array as Arr, Effect, Layer, Option, Stream } from "effect"
import { Queue } from "../Queue.ts"
import { isVideoId } from "./audio.ts"
import { AudioStore } from "./audioStore.ts"
import { type PlanSource, Prefetcher, queueJobs } from "./prefetch.ts"

/*
 * Keeps the singer queue's songs downloading ahead of their turn. Every time
 * the queue changes, its songs become the prefetcher's `Queue:` plan (the
 * front of the queue first) and are protected from cache eviction.
 */

const SOURCE: PlanSource = "Queue:room"

/** The YouTube video a song plays, if its `videoId` is a valid YouTube video id. */
export const videoIdOf = (song: Song): Option.Option<string> =>
  isVideoId(song.videoId) ? Option.some(song.videoId) : Option.none()

/** The queue's video ids, in queue order, each once. */
export const queueVideoIds = (entries: ReadonlyArray<QueueEntry>): ReadonlyArray<string> =>
  Arr.dedupe(Arr.getSomes(Arr.map(entries, (entry) => videoIdOf(entry.song))))

export const QueuePrefetchLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const queue = yield* Queue
    const prefetcher = yield* Prefetcher
    const store = yield* AudioStore
    const plan = (entries: ReadonlyArray<QueueEntry>) => {
      const videoIds = queueVideoIds(entries)
      return Effect.andThen(store.protect(SOURCE, videoIds), prefetcher.plan(SOURCE, queueJobs(videoIds)))
    }
    // Start now, so the subscription exists before the layer finishes building.
    yield* queue.changes.pipe(Stream.runForEach(plan), Effect.forkScoped({ startImmediately: true }))
    yield* Effect.flatMap(queue.list, plan)
  })
)
