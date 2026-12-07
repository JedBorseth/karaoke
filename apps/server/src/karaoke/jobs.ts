import { Context, Deferred, Duration, Effect, Exit, Layer, type Scope, Semaphore } from "effect"

/** How long a failed job waits before telling its failure, in case the server is stopping. */
export const FAILURE_GRACE = Duration.millis(500)

/** How long a job's child process has to exit once it is told to stop (SIGTERM), before it is killed (SIGKILL). */
export const KILL_GRACE = Duration.seconds(3)

/** Completes when the process receives SIGTERM or SIGINT, while the scope is open. */
export const processStopping: Effect.Effect<Deferred.Deferred<void>, never, Scope.Scope> = Effect.gen(function* () {
  const stopping = yield* Deferred.make<void>()
  const onSignal = () => {
    Deferred.doneUnsafe(stopping, Exit.void)
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGTERM", onSignal)
      process.on("SIGINT", onSignal)
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGTERM", onSignal)
        process.off("SIGINT", onSignal)
      })
  )
  return stopping
})

/**
 * The karaoke server's heavy work, one job at a time: separating a song's
 * vocals and moving a backing track to another key each keep CPU cores (or
 * the GPU) busy for a while, so they take turns rather than starve the box
 * between them.
 *
 * Jobs stop with the server. Once it is told to stop (SIGTERM or SIGINT),
 * the running job is interrupted at once, which kills its child process,
 * and no other starts: the server's HTTP side may take a while longer to
 * close its connections, and a restarted server must not find the old one
 * still rendering. A job that fails just as the server stops (its process
 * killed along with the server's) is interrupted rather than told as a
 * failure.
 */
export class KaraokeJobs extends Context.Service<
  KaraokeJobs,
  {
    /**
     * Runs `job` once no other heavy job is running. It is interrupted, and
     * never started, once the server is stopping.
     */
    readonly run: <A, E, R>(job: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  }
>()("karaoke/KaraokeJobs") {
  /** Jobs that stop when the process is told to (SIGTERM or SIGINT), or the layer closes. */
  static readonly layer = Layer.effect(KaraokeJobs)(
    Effect.flatMap(processStopping, (stopping) => makeKaraokeJobs(stopping))
  )
}

/** Heavy jobs taking turns, interrupted once `stopping` completes. */
export const makeKaraokeJobs = (stopping: Deferred.Deferred<void>) =>
  Effect.map(Semaphore.make(1), (lock) =>
    KaraokeJobs.of({
      run: (job) =>
        Effect.suspend(() =>
          Deferred.isDoneUnsafe(stopping)
            ? Effect.interrupt
            : Effect.raceFirst(
                lock.withPermit(job).pipe(Effect.tapError(() => Effect.sleep(FAILURE_GRACE))),
                Effect.andThen(Deferred.await(stopping), Effect.interrupt)
              )
        )
    })
  )
