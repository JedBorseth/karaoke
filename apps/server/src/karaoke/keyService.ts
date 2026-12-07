import { KeyChangeUnavailable, type QueueEntry } from "@karaoke/api"
import {
  Array as Arr,
  Config,
  Context,
  Duration,
  Effect,
  Queue as EffectQueue,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Stream,
  SubscriptionRef
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { AudioStore } from "../audio/audioStore.ts"
import { Queue } from "../Queue.ts"
import type { TrackFile } from "./cache.ts"
import { KaraokeJobs, KILL_GRACE } from "./jobs.ts"
import {
  type CachedRender,
  durationOf,
  hasRubberband,
  initialKeyState,
  type KeyRender,
  type KeySource,
  type KeyState,
  nextRender,
  parseRenderFile,
  progressFraction,
  progressSecondsOf,
  renderArgs,
  renderFile,
  renderId,
  rendersToEvict,
  wantedRenders,
  withKeys
} from "./keys.ts"
import { KaraokePrep } from "./service.ts"
import { dropStrayTemps, tempPath, thisProcess } from "./temp.ts"

/*
 * Key changes: each queue entry that asks for another key gets its backing
 * track rendered there with ffmpeg's rubberband filter (tempo unchanged),
 * kept under `<KARAOKE_DATA_DIR>/karaoke/keys/<videoId>/<n>.<source>.m4a`
 * in a small LRU cache. Renders follow the queue, front first, one at a
 * time, taking turns with vocal separation (`KaraokeJobs`). Each waits for
 * separation to settle, so it moves the instrumental when there is one and
 * the original song when there won't be. `annotate` folds a render's
 * progress into the entry's prep status, so the session holds the entry's
 * turn until it is done (see `keys.ts`).
 *
 * Without rubberband in ffmpeg (some builds leave it out), asking for a key
 * fails with `KeyChangeUnavailable`, and entries that ask anyway read
 * `KeyFailed` and play in the original key.
 */

/** A four-minute song renders in about 15 s on one core; this is plenty. */
const RENDER_TIMEOUT = Duration.minutes(10)
const FILTERS_TIMEOUT = Duration.seconds(10)
/** About 6 MB a render: some 80 of them. */
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024
/** Log lines of a failed render kept for its error. */
const LOG_LINES = 12

export class KeyShifts extends Context.Service<
  KeyShifts,
  {
    /** Fails when this server can't change keys (its ffmpeg has no rubberband). */
    readonly check: Effect.Effect<void, KeyChangeUnavailable>
    /** Entries (with separation's prep status) with their key changes folded into their prep status. */
    readonly annotate: (entries: ReadonlyArray<QueueEntry>) => Effect.Effect<ReadonlyArray<QueueEntry>>
    /** Emits whenever a render's progress or outcome changes. */
    readonly changes: Stream.Stream<void>
    /** A rendered backing track, marking it used. */
    readonly file: (videoId: string, keyShift: number, source: KeySource) => Effect.Effect<Option.Option<TrackFile>>
  }
>()("karaoke/KeyShifts") {
  /** No renders: keys are accepted and entries left as they are. For tests and in-process servers. */
  static readonly layerNone = Layer.succeed(KeyShifts)(
    KeyShifts.of({
      check: Effect.void,
      annotate: Effect.succeed,
      changes: Stream.never,
      file: () => Effect.succeedNone
    })
  )
}

class RenderError extends Schema.TaggedError<RenderError>()("RenderError", { message: Schema.String }) {}

export const KeyShiftsLive = Layer.effect(KeyShifts)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const store = yield* AudioStore
    const queue = yield* Queue
    const prep = yield* KaraokePrep
    const jobs = yield* KaraokeJobs

    const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
    const directory = path.resolve(dataDir, "karaoke", "keys")
    const maxBytes = yield* Config.Number("KARAOKE_KEYS_MAX_BYTES").pipe(Config.withDefault(DEFAULT_MAX_BYTES))
    const ffmpeg = yield* Config.String("FFMPEG_PATH").pipe(Config.withDefault("ffmpeg"))

    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)

    const pathOf = (render: KeyRender) => path.join(directory, ...renderFile(render))
    const songFolders = fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const filesIn = (videoId: string) =>
      fs.readDirectory(path.join(directory, videoId)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

    // Renders a server that is gone left half written (a server still stopping finishes with its own).
    yield* Effect.forEach(yield* songFolders, (videoId) => dropStrayTemps(fs, path, path.join(directory, videoId)), {
      discard: true
    })

    // RUBBERBAND

    const rubberband = yield* spawner.string(ChildProcess.make(ffmpeg, ["-hide_banner", "-filters"])).pipe(
      Effect.timeout(FILTERS_TIMEOUT),
      Effect.map(hasRubberband),
      Effect.orElseSucceed(() => false)
    )
    const missingMessage = "This server can't change keys: its ffmpeg has no rubberband filter"
    if (rubberband) yield* Effect.logInfo("Key change is available (ffmpeg has rubberband)")
    else yield* Effect.logWarning(`${missingMessage}. Install an ffmpeg built with --enable-librubberband.`)

    // STATE

    const state = yield* SubscriptionRef.make<KeyState>({
      ...initialKeyState,
      rubberband: rubberband ? { _tag: "Ready" } : { _tag: "Missing", message: missingMessage }
    })
    const wake = yield* EffectQueue.sliding<void>(1)
    const update = (f: (current: KeyState) => KeyState) => SubscriptionRef.update(state, f)
    const signal = EffectQueue.offer(wake, undefined)

    const mtimeOf = (file: string) =>
      fs.stat(file).pipe(
        Effect.map((info) => Option.map(info.mtime, (date) => date.getTime())),
        Effect.orElseSucceed(() => Option.none<number>())
      )

    /**
     * Whether a render is on disk and newer than its source: an instrumental
     * separated again (a new separation version) needs its keys made again.
     * A song's original audio never changes.
     */
    const isRendered = (render: KeyRender) =>
      Effect.gen(function* () {
        const made = yield* mtimeOf(pathOf(render))
        if (Option.isNone(made)) return false
        if (render.source === "original") return true
        const source = yield* prep.file(render.videoId, "instrumental")
        if (Option.isNone(source)) return true
        const changed = yield* mtimeOf(source.value.path)
        return Option.isNone(changed) || changed.value <= made.value
      })

    /** The queue changed, or separation moved on: work out the renders it wants now. */
    const refresh = Effect.gen(function* () {
      const entries = yield* Effect.flatMap(queue.list, prep.annotate)
      const wanted = wantedRenders(entries)
      const known = yield* SubscriptionRef.get(state)
      const fresh = Arr.filter(wanted, (render) => !known.wanted.some((w) => renderId(w) === renderId(render)))
      const found = yield* Effect.filter(fresh, isRendered)
      yield* update((s) => ({
        ...s,
        wanted,
        rendered: new Set([...s.rendered, ...Arr.map(found, renderId)])
      }))
      yield* signal
    })

    // RENDERING

    const setProgress = (id: string, progress: number) =>
      update((s) =>
        Option.isSome(s.working) && s.working.value.id === id && s.working.value.progress === progress
          ? s
          : { ...s, working: Option.some({ id, progress }) }
      )

    const runFfmpeg = (render: KeyRender, input: string, output: string) =>
      Effect.gen(function* () {
        const id = renderId(render)
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "nice",
            [
              "-n",
              "19",
              ffmpeg,
              ...renderArgs({
                input,
                output,
                semitones: render.keyShift,
                // The original has its vocals in it: keep their formants.
                formant: render.source === "original"
              })
            ],
            // Stopped with the server: ffmpeg gets SIGTERM when the job is interrupted, and SIGKILL if it lingers.
            { forceKillAfter: KILL_GRACE }
          )
        )
        const log: Array<string> = []
        let duration = 0
        const onLog = (line: string) =>
          Effect.sync(() => {
            if (duration === 0) duration = Option.getOrElse(durationOf(line), () => 0)
            if (line.trim() === "") return
            log.push(line)
            if (log.length > LOG_LINES) log.shift()
          })
        const onProgress = (line: string) =>
          Option.match(progressSecondsOf(line), {
            onNone: () => Effect.void,
            onSome: (seconds) => setProgress(id, progressFraction(seconds, duration))
          })
        const [exitCode] = yield* Effect.all(
          [
            handle.exitCode,
            handle.stderr.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLog)),
            handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onProgress))
          ],
          { concurrency: "unbounded" }
        )
        if (exitCode !== 0) {
          return yield* new RenderError({
            message: `Changing the key failed (ffmpeg exit ${exitCode}): ${log.join("\n").trim().slice(-300)}`
          })
        }
      }).pipe(
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(new RenderError({ message: error.message }))),
        Effect.timeoutOrElse({
          duration: RENDER_TIMEOUT,
          orElse: () => Effect.fail(new RenderError({ message: "Changing the key took too long" }))
        })
      )

    /** Trims the renders under their cap, keeping the ones the queue wants. */
    const evict = Effect.gen(function* () {
      const cached: Array<CachedRender> = []
      const files = new Map<string, string>()
      for (const videoId of yield* songFolders) {
        for (const file of yield* filesIn(videoId)) {
          const maybeRender = parseRenderFile(videoId, file)
          if (Option.isNone(maybeRender)) continue
          const full = path.join(directory, videoId, file)
          const info = yield* Effect.option(fs.stat(full))
          if (Option.isNone(info)) continue
          const id = renderId(maybeRender.value)
          files.set(id, full)
          cached.push({
            id,
            size: Number(info.value.size),
            usedAt: Option.match(info.value.mtime, { onNone: () => 0, onSome: (date) => date.getTime() })
          })
        }
      }
      const { wanted } = yield* SubscriptionRef.get(state)
      const evicted = rendersToEvict(cached, maxBytes, new Set(Arr.map(wanted, renderId)))
      yield* Effect.forEach(
        evicted,
        (render) => {
          const file = files.get(render.id)
          return file === undefined ? Effect.void : Effect.ignore(fs.remove(file))
        },
        { discard: true }
      )
      const gone = new Set(Arr.map(evicted, (render) => render.id))
      yield* update((s) => ({ ...s, rendered: new Set(Arr.filter([...s.rendered], (id) => !gone.has(id))) }))
    })

    const make = (render: KeyRender) =>
      Effect.gen(function* () {
        const id = renderId(render)
        const started = Date.now()
        const input =
          render.source === "instrumental"
            ? yield* Effect.flatMap(prep.file(render.videoId, "instrumental"), (file) =>
                Option.match(file, {
                  onNone: () => Effect.fail(new RenderError({ message: "The instrumental is gone" })),
                  onSome: (found) => Effect.succeed(found.path)
                })
              )
            : yield* store
                .ensure(render.videoId)
                .pipe(
                  Effect.mapError((error) => new RenderError({ message: `The song's audio is gone: ${error.message}` }))
                )
        const output = pathOf(render)
        // Written aside under this process's own name, so a server restarted
        // while this one stops never writes the same file.
        const part = tempPath(output, thisProcess)
        yield* jobs.run(
          Effect.gen(function* () {
            yield* fs
              .makeDirectory(path.dirname(output), { recursive: true })
              .pipe(Effect.mapError((error) => new RenderError({ message: error.message })))
            yield* setProgress(id, 0)
            yield* runFfmpeg(render, input, part)
            yield* fs.rename(part, output).pipe(Effect.mapError((error) => new RenderError({ message: error.message })))
          })
        )
        yield* update((s) => ({ ...s, rendered: new Set([...s.rendered, id]) }))
        yield* Effect.logInfo(
          `Moved the ${render.source} ${render.keyShift > 0 ? "+" : ""}${render.keyShift} semitones in ${Math.round((Date.now() - started) / 1000)} s`,
          render.videoId
        )
        yield* evict
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // Another server process (one stopping as this one started) may have finished it.
            if (yield* isRendered(render)) {
              yield* Effect.logInfo("The key was rendered after all", renderId(render), error.message)
              yield* update((s) => ({ ...s, rendered: new Set([...s.rendered, renderId(render)]) }))
              return
            }
            yield* Effect.logWarning("Changing the key failed", renderId(render), error.message)
            yield* update((s) => ({
              ...s,
              failures: new Map([...s.failures, [renderId(render), { message: error.message, at: Date.now() }]])
            }))
          })
        ),
        Effect.ensuring(
          Effect.andThen(
            Effect.ignore(fs.remove(tempPath(pathOf(render), thisProcess), { force: true })),
            update((s) => ({ ...s, working: Option.none() }))
          )
        ),
        Effect.withSpan("KeyShifts.render", { attributes: { render: renderId(render) } })
      )

    const work = Effect.gen(function* () {
      const maybeRender = nextRender(yield* SubscriptionRef.get(state), Date.now())
      if (Option.isNone(maybeRender)) {
        yield* EffectQueue.take(wake)
        return
      }
      yield* make(maybeRender.value)
    })

    yield* Effect.forkScoped(Effect.forever(work))
    // Start now, so the subscriptions exist before the layer finishes building.
    yield* Stream.merge(queue.changes, prep.statuses).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true })
    )
    yield* refresh

    return KeyShifts.of({
      check: rubberband ? Effect.void : Effect.fail(new KeyChangeUnavailable({ message: missingMessage })),
      annotate: (entries) => Effect.map(SubscriptionRef.get(state), (s) => withKeys(entries, s, Date.now())),
      changes: SubscriptionRef.changes(state).pipe(Stream.drop(1), Stream.as(undefined)),
      file: (videoId, keyShift, source) =>
        Effect.gen(function* () {
          const file = pathOf({ videoId, keyShift, source })
          const info = yield* Effect.option(fs.stat(file))
          if (Option.isNone(info)) return Option.none<TrackFile>()
          yield* Effect.ignore(fs.utimes(file, new Date(), new Date()))
          return Option.some({ path: file, size: Number(info.value.size) })
        })
    })
  })
)
