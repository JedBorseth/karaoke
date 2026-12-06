import { Context, Effect, Layer, Semaphore } from "effect"

/**
 * The karaoke server's heavy work, one job at a time: separating a song's
 * vocals and moving a backing track to another key each keep CPU cores (or
 * the GPU) busy for a while, so they take turns rather than starve the box
 * between them.
 */
export class KaraokeJobs extends Context.Service<
  KaraokeJobs,
  {
    /** Runs `job` once no other heavy job is running. */
    readonly run: <A, E, R>(job: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  }
>()("karaoke/KaraokeJobs") {
  static readonly layer = Layer.effect(KaraokeJobs)(
    Effect.map(Semaphore.make(1), (lock) => KaraokeJobs.of({ run: (job) => lock.withPermit(job) }))
  )
}
