// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Array as Arr, Cause, Context, Duration, Effect, Exit, Layer, Option, Queue } from "effect"
import { AudioSource } from "./audio.ts"
import { AudioStore } from "./audioStore.ts"

/*
 * Gets songs ready before anyone presses Play. Sources (the singer queue,
 * later a search page) each hand over a plan: songs to download whole, and
 * songs to only find a link for (the slow part, so they start in about a
 * second). A new plan from a source replaces its old one.
 *
 * Two workers take the most urgent job first. A song someone is waiting on
 * never queues behind this: players call `AudioStore` directly, and these
 * workers hold at most two of yt-dlp's three slots. Every yt-dlp run here
 * counts against a daily limit, and a run of failures (YouTube pushing back,
 * or yt-dlp missing) pauses prefetching for a while.
 *
 * Once a song is downloaded whole, the `AfterDownload` hook runs for it;
 * when its download fails, `DownloadFailed` does.
 */

/** Whose plan: the room's singer queue (`Queue:<room>`) or a page someone is browsing (`Page:<owner>`). */
export type PlanSource = `${"Queue" | "Page"}:${string}`

export interface PrefetchJob {
  readonly videoId: string
  /** `Download` saves the whole song; `Resolve` only finds its link. */
  readonly kind: "Download" | "Resolve"
  /** Lower runs first. */
  readonly priority: number
}

export class Prefetcher extends Context.Service<
  Prefetcher,
  {
    readonly plan: (source: PlanSource, jobs: ReadonlyArray<PrefetchJob>) => Effect.Effect<void>
  }
>()("karaoke/Prefetcher") {}

/**
 * Runs after a prefetch job has the whole song on disk. The default does
 * nothing; the server provides it to `PrefetcherLive` so vocal separation
 * (`karaoke/service.ts`) picks the song up, its backing track ready before
 * its turn.
 */
export const AfterDownload = Context.Reference<(videoId: string) => Effect.Effect<void>>("karaoke/AfterDownload", {
  defaultValue: () => () => Effect.void
})

/** Runs when a prefetch job could not download a song, with why. The default does nothing. */
export const DownloadFailed = Context.Reference<(videoId: string, message: string) => Effect.Effect<void>>(
  "karaoke/DownloadFailed",
  { defaultValue: () => () => Effect.void }
)

const WORKERS = 2
/** yt-dlp runs prefetching may spend in a day, leaving room for real plays. */
export const DAILY_YT_DLP_RUNS = 400
const DAY_MS = 24 * 60 * 60 * 1000
export const FAILURES_BEFORE_PAUSE = 3
const PAUSE = Duration.minutes(15)

/** Page songs: the first `downloads` saved whole, the rest only resolved. */
export const pageJobs = (
  videoIds: ReadonlyArray<string>,
  downloads: number,
  resolves: number
): ReadonlyArray<PrefetchJob> =>
  Arr.map(Arr.take(videoIds, downloads + resolves), (videoId, index) =>
    index < downloads
      ? { videoId, kind: "Download", priority: 1.5 + index }
      : { videoId, kind: "Resolve", priority: 10 + index }
  )

/** Queue songs: every one downloaded, the front of the queue first. */
export const queueJobs = (videoIds: ReadonlyArray<string>): ReadonlyArray<PrefetchJob> =>
  Arr.map(Arr.dedupe(videoIds), (videoId, index) => ({ videoId, kind: "Download", priority: index }))

/**
 * Take the most urgent job out of the plans, skipping songs a worker is
 * already on. Earlier sources win ties.
 */
export const takeNextJob = (
  plans: Map<PlanSource, Array<PrefetchJob>>,
  running: ReadonlySet<string>
): Option.Option<PrefetchJob> => {
  let best: { source: PlanSource; index: number; job: PrefetchJob } | undefined
  for (const [source, jobs] of plans) {
    jobs.forEach((job, index) => {
      if (running.has(job.videoId)) return
      if (best === undefined || job.priority < best.job.priority) {
        best = { source, index, job }
      }
    })
  }
  if (best === undefined) return Option.none()
  plans.get(best.source)?.splice(best.index, 1)
  return Option.some(best.job)
}

/**
 * The prefetcher's yt-dlp budget: at most `DAILY_YT_DLP_RUNS` runs in any
 * 24 hours, and a 15 minute pause after `FAILURES_BEFORE_PAUSE` failures in a
 * row. Pure state, so it's testable with a fake clock.
 */
export class RunBudget {
  #runs: Array<number> = []
  #failuresInARow = 0
  #pausedUntil = 0
  readonly dailyRuns: number
  readonly pauseMs: number

  constructor(dailyRuns: number = DAILY_YT_DLP_RUNS, pauseMs: number = Duration.toMillis(PAUSE)) {
    this.dailyRuns = dailyRuns
    this.pauseMs = pauseMs
  }

  /** Whether a run may start at `now`; counts it if so. */
  spend(now: number): "Spent" | "Paused" | "OverBudget" {
    if (now < this.#pausedUntil) return "Paused"
    this.#runs = this.#runs.filter((at) => now - at < DAY_MS)
    if (this.#runs.length >= this.dailyRuns) return "OverBudget"
    this.#runs.push(now)
    return "Spent"
  }

  /** Record a run's outcome; `true` when this failure starts a pause. */
  note(isSuccess: boolean, now: number): boolean {
    if (isSuccess) {
      this.#failuresInARow = 0
      return false
    }
    this.#failuresInARow += 1
    if (this.#failuresInARow < FAILURES_BEFORE_PAUSE) return false
    this.#failuresInARow = 0
    this.#pausedUntil = now + this.pauseMs
    return true
  }
}

export const PrefetcherLive = Layer.effect(Prefetcher)(
  Effect.gen(function* () {
    const store = yield* AudioStore
    const audioSource = yield* AudioSource
    const afterDownloadHook = yield* AfterDownload
    const downloadFailedHook = yield* DownloadFailed
    const plans = new Map<PlanSource, Array<PrefetchJob>>()
    const running = new Set<string>()
    const wake = yield* Queue.sliding<void>(WORKERS)
    const budget = new RunBudget()
    let isOverBudgetLogged = false

    /** Whether prefetching may run yt-dlp now; counts the run if so. */
    const spendRun = Effect.gen(function* () {
      const outcome = budget.spend(Date.now())
      if (outcome === "OverBudget" && !isOverBudgetLogged) {
        isOverBudgetLogged = true
        yield* Effect.logWarning(`Prefetching paused: ${DAILY_YT_DLP_RUNS} yt-dlp runs in the last day`)
      }
      if (outcome === "Spent") isOverBudgetLogged = false
      return outcome === "Spent"
    })

    const noteResult = (isSuccess: boolean) =>
      budget.note(isSuccess, Date.now())
        ? Effect.logWarning("Prefetching paused for 15 minutes after repeated yt-dlp failures")
        : Effect.void

    const afterDownload = (job: PrefetchJob) => (job.kind === "Download" ? afterDownloadHook(job.videoId) : Effect.void)

    const run = (job: PrefetchJob) =>
      Effect.gen(function* () {
        if (yield* store.isStored(job.videoId)) {
          yield* afterDownload(job)
          return
        }
        const needsYtDlp = !(yield* audioSource.isResolved(job.videoId))
        if (needsYtDlp && !(yield* spendRun)) return
        const exit = yield* Effect.exit(
          job.kind === "Download"
            ? Effect.asVoid(store.ensure(job.videoId))
            : Effect.asVoid(audioSource.resolve(job.videoId))
        )
        if (needsYtDlp) yield* noteResult(Exit.isSuccess(exit))
        if (Exit.isSuccess(exit)) {
          yield* afterDownload(job)
        } else {
          yield* Effect.logWarning("Prefetching a song failed", job.videoId, Cause.pretty(exit.cause))
          if (job.kind === "Download") {
            const error = Cause.squash(exit.cause)
            yield* downloadFailedHook(job.videoId, error instanceof Error ? error.message : String(error))
          }
        }
      }).pipe(
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => running.delete(job.videoId)),
            // A job left waiting on this song can go now.
            Queue.offer(wake, undefined)
          )
        ),
        Effect.withSpan("Prefetcher.run", { attributes: { videoId: job.videoId, kind: job.kind } })
      )

    const worker = Effect.gen(function* () {
      const maybeJob = takeNextJob(plans, running)
      if (Option.isNone(maybeJob)) {
        yield* Queue.take(wake)
        return
      }
      const job = maybeJob.value
      running.add(job.videoId)
      // One job's bug is logged; the worker goes on to the next.
      yield* run(job).pipe(
        Effect.catchCause((cause) => Effect.logError("Prefetching a song failed", job.videoId, Cause.pretty(cause)))
      )
    }).pipe(Effect.forever)

    yield* Effect.forEach(Arr.range(1, WORKERS), () => Effect.forkScoped(worker), { discard: true })

    return Prefetcher.of({
      plan: (source, jobs) =>
        Effect.andThen(
          Effect.sync(() => {
            plans.set(source, [...jobs])
          }),
          Effect.forEach(Arr.range(1, WORKERS), () => Queue.offer(wake, undefined), { discard: true })
        )
    })
  })
)
