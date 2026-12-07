import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { SongId } from "@karaoke/api"
import { ConfigProvider, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Ref, Schedule } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { AudioStore } from "../src/audio/audioStore.ts"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { FAILURE_GRACE, KaraokeJobs, KILL_GRACE, makeKaraokeJobs } from "../src/karaoke/jobs.ts"
import { KeyShifts, KeyShiftsLive } from "../src/karaoke/keyService.ts"
import { KaraokePrep } from "../src/karaoke/service.ts"
import { isProcessAlive, tempPath } from "../src/karaoke/temp.ts"
import { Queue } from "../src/Queue.ts"

const tempDirectory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-jobs-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
)

/** Waits (on the real clock) until `check` holds, for up to `seconds`. */
const eventuallyEffect = <E, R>(what: string, check: Effect.Effect<boolean, E, R>, seconds = 10) =>
  Effect.flatMap(check, (holds) => (holds ? Effect.void : Effect.fail(what))).pipe(
    Effect.retry(Schedule.spaced(Duration.millis(50)).pipe(Schedule.upTo({ duration: Duration.seconds(seconds) }))),
    Effect.orDie
  )
const eventually = (what: string, check: () => boolean, seconds = 10) =>
  eventuallyEffect(what, Effect.sync(check), seconds)

describe("KaraokeJobs", () => {
  it.effect("runs one job at a time", () =>
    Effect.gen(function* () {
      const jobs = yield* makeKaraokeJobs(yield* Deferred.make<void>())
      const running = yield* Ref.make(0)
      const most = yield* Ref.make(0)
      const job = Effect.gen(function* () {
        const now = yield* Ref.updateAndGet(running, (n) => n + 1)
        yield* Ref.update(most, (m) => Math.max(m, now))
        yield* Effect.sleep(Duration.seconds(1))
        yield* Ref.update(running, (n) => n - 1)
      })
      const fiber = yield* Effect.forkChild(Effect.all([jobs.run(job), jobs.run(job)], { concurrency: 2 }))
      yield* TestClock.adjust(Duration.seconds(2))
      yield* Fiber.join(fiber)
      assert.strictEqual(yield* Ref.get(most), 1)
    })
  )

  it.effect("interrupts the running job once the server is stopping, and starts no other", () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>()
      const jobs = yield* makeKaraokeJobs(stopping)
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Ref.make(false)
      const running = yield* Effect.forkChild(
        jobs.run(
          Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Ref.set(interrupted, true))
          )
        )
      )
      const waiting = yield* Effect.forkChild(jobs.run(Effect.succeed("ran")))
      yield* Deferred.await(started)
      yield* Deferred.succeed(stopping, undefined)

      const exit = yield* Fiber.await(running)
      assert.isTrue(Exit.hasInterrupts(exit))
      assert.isTrue(yield* Ref.get(interrupted))
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiting)))
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(jobs.run(Effect.succeed("late")))))
    })
  )

  it.effect("tells a job's failure after a moment, unless the server is stopping by then", () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>()
      const jobs = yield* makeKaraokeJobs(stopping)

      const failing = yield* Effect.forkChild(Effect.exit(jobs.run(Effect.fail("ffmpeg exit 255"))))
      yield* TestClock.adjust(FAILURE_GRACE)
      assert.deepStrictEqual(yield* Fiber.join(failing), Exit.fail("ffmpeg exit 255"))

      // Its process died with the server's: the server stopping makes that an interruption.
      const killed = yield* Effect.forkChild(Effect.exit(jobs.run(Effect.fail("ffmpeg exit 255"))))
      yield* Effect.yieldNow
      yield* Deferred.succeed(stopping, undefined)
      const exit = yield* Fiber.join(killed)
      assert.isTrue(Exit.hasInterrupts(exit))
      assert.isFalse(Exit.hasFails(exit))
    })
  )

  it.live("kills a job's child process when it is interrupted, by SIGKILL if SIGTERM is ignored", () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>()
      const jobs = yield* makeKaraokeJobs(stopping)
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const pid = yield* Deferred.make<number>()
      const job = Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("sh", ["-c", "trap '' TERM; while :; do sleep 0.1; done"], {
            forceKillAfter: KILL_GRACE
          })
        )
        yield* Deferred.succeed(pid, handle.pid)
        return yield* handle.exitCode
      }).pipe(Effect.scoped)
      const fiber = yield* Effect.forkChild(jobs.run(job))
      const childPid = yield* Deferred.await(pid)
      assert.isTrue(isProcessAlive(childPid))

      const stoppedAt = Date.now()
      yield* Deferred.succeed(stopping, undefined)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)))
      assert.isFalse(isProcessAlive(childPid))
      assert.isBelow(Date.now() - stoppedAt, Duration.toMillis(KILL_GRACE) + 2000)
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

const SONG = SEED_SONGS[0]
if (SONG === undefined) throw new Error("No seed songs")
const VIDEO_ID = SongId.make(SONG.videoId)

/**
 * An ffmpeg that has rubberband and renders as `mode` (a file beside it)
 * says: `hang` writes half the output and never finishes, `done` writes it
 * and exits. Each render adds its pid to `pids`.
 */
const FAKE_FFMPEG = `#!/bin/sh
dir=$(dirname "$0")
if [ "$2" = "-filters" ]; then
  echo " ... rubberband        A->A       Apply time-stretching and pitch-shifting."
  exit 0
fi
for arg; do out="$arg"; done
echo $$ >> "$dir/pids"
printf half > "$out"
if [ "$(cat "$dir/mode")" = "hang" ]; then exec sleep 600; fi
printf rendered > "$out"
`

describe("KeyShiftsLive across a restart", () => {
  it.live("stops a render with the server, records no failure, and the next server renders it cleanly", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDirectory
      const ffmpeg = join(dataDir, "ffmpeg")
      writeFileSync(ffmpeg, FAKE_FFMPEG)
      chmodSync(ffmpeg, 0o755)
      writeFileSync(join(dataDir, "song.m4a"), "song")
      const pids = () =>
        existsSync(join(dataDir, "pids"))
          ? readFileSync(join(dataDir, "pids"), "utf8").trim().split("\n").map(Number)
          : []
      const keyFolder = join(dataDir, "karaoke", "keys", VIDEO_ID)
      const rendered = join(keyFolder, "2.original.m4a")

      const audio = Layer.succeed(AudioStore)(
        AudioStore.of({
          open: () => Effect.die("not used"),
          ensure: () => Effect.succeed(join(dataDir, "song.m4a")),
          isStored: () => Effect.succeed(true),
          markPlayed: () => Effect.void,
          protect: () => Effect.void
        })
      )
      // One server: its key changes and its jobs, stopped when `stopping` completes.
      const server = (stopping: Deferred.Deferred<void>) =>
        KeyShiftsLive.pipe(
          Layer.provide(Layer.effect(KaraokeJobs)(makeKaraokeJobs(stopping))),
          Layer.provide(KaraokePrep.layerNone),
          Layer.provide(audio),
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KARAOKE_DATA_DIR: dataDir, FFMPEG_PATH: ffmpeg } }))
          )
        )
      const prepOf = (keys: KeyShifts["Service"]) =>
        Effect.gen(function* () {
          const entries = yield* Effect.flatMap((yield* Queue).list, keys.annotate)
          return entries[0]?.prep
        })

      // The queue outlives the servers, as the SQLite one does.
      yield* Effect.gen(function* () {
        const queue = yield* Queue
        yield* queue.enqueue({ singer: "Freddie", songId: VIDEO_ID, keyShift: 2 })

        // The first server starts the render, then is told to stop.
        writeFileSync(join(dataDir, "mode"), "hang")
        const first = yield* Deferred.make<void>()
        yield* Effect.scoped(
          Effect.gen(function* () {
            const keys = Context.get(yield* Layer.build(server(first)), KeyShifts)
            yield* eventually("the render starts", () => pids().length === 1)
            const [renderPid = 0] = pids()
            assert.isTrue(isProcessAlive(renderPid))
            assert.strictEqual(
              readdirSync(keyFolder).filter((name) => name.endsWith(".part")).length,
              1,
              "it writes aside"
            )

            yield* Deferred.succeed(first, undefined)
            yield* eventually("ffmpeg is killed", () => !isProcessAlive(renderPid), 5)
            yield* eventually("its temp is gone", () => readdirSync(keyFolder).length === 0, 5)
            // Interrupted, not failed: still waiting for its key, never `KeyFailed`.
            const prep = yield* prepOf(keys)
            assert.strictEqual(prep?._tag, "ChangingKey")
          })
        )
        assert.isFalse(existsSync(rendered))

        // A half-written render a killed server left behind, under this process's pid from an earlier run.
        writeFileSync(tempPath(rendered, { pid: process.pid, token: "0ld0" }), "half")
        writeFileSync(join(dataDir, "mode"), "done")
        yield* Effect.scoped(
          Effect.gen(function* () {
            const keys = Context.get(yield* Layer.build(server(yield* Deferred.make<void>())), KeyShifts)
            yield* eventually("the render is done", () => existsSync(rendered))
            assert.strictEqual(readFileSync(rendered, "utf8"), "rendered")
            assert.deepStrictEqual(readdirSync(keyFolder), ["2.original.m4a"])
            // Plays in its key: the entry's prep reads as separation's again (none here), not `KeyFailed`.
            yield* eventuallyEffect(
              "the entry reads rendered",
              Effect.map(prepOf(keys), (prep) => prep === undefined)
            )
          })
        )
      }).pipe(Effect.provide(Queue.layerMemory), Effect.provide(Catalog.makeMemoryLayer(SEED_SONGS)))
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
