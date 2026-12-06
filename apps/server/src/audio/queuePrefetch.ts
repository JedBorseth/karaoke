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

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "music.youtube.com", "m.youtube.com"])

/**
 * The YouTube video a song plays: its id when that is a video id, or the `v`
 * parameter of a YouTube `trackUrl`. Songs without one are skipped.
 */
export const videoIdOf = (song: Song): Option.Option<string> => {
  if (isVideoId(song.id)) return Option.some(song.id)
  if (song.trackUrl === undefined || !URL.canParse(song.trackUrl)) return Option.none()
  const url = new URL(song.trackUrl)
  const maybeId =
    url.hostname === "youtu.be"
      ? url.pathname.slice(1)
      : YOUTUBE_HOSTS.has(url.hostname)
        ? url.searchParams.get("v")
        : null
  return maybeId !== null && isVideoId(maybeId) ? Option.some(maybeId) : Option.none()
}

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
