// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { fileURLToPath } from "node:url"
import type { PrepStatus, QueueEntry, Show, SongId } from "@karaoke/api"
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
  Order,
  Path,
  Result,
  Schema,
  Stream,
  SubscriptionRef
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { AudioStore } from "../audio/audioStore.ts"
import { queueVideoIds } from "../audio/queuePrefetch.ts"
import { Queue } from "../Queue.ts"
import { AnalysisJson, keptAnalysis, SHOW_FILE, showText } from "../show/analysis.ts"
import { composeShow } from "../show/compose.ts"
import { ShowRunnerArgsJson } from "../show/runnerArgs.ts"
import { type KaraokePart, makeKaraokeCache, type TrackFile } from "./cache.ts"
import type { SongChart } from "./chart.ts"
import { ChartLyrics, makeChartStore, PITCH_FILE } from "./charts.ts"
import {
  CUDA_PROVIDER_FIX,
  CUDA_PROVIDER_LIBRARY,
  cudaProviderPath,
  hasCudaBuild,
  onnxRuntimeFolder
} from "./cudaProvider.ts"
import {
  type Device,
  type DeviceSetting,
  deviceLabel,
  NVIDIA_SMI_ARGS,
  parseDeviceSetting,
  parseGpus,
  pickDevice
} from "./device.ts"
import { HandChartVerdict } from "./handChart.ts"
import { HandCharts } from "./handCharts.ts"
import { KaraokeJobs, KILL_GRACE } from "./jobs.ts"
import { LETTERS_FILE, lettersModelOf } from "./letters.ts"
import {
  type AlignModel,
  BEATS_MODEL,
  checkAlignModel,
  checkModel,
  checkShowModels,
  ensurePitchModel,
  findAlignModel,
  KARAOKE_MODEL,
  PITCH_MODEL,
  STEMS_MODEL
} from "./model.ts"
import { NOTE_MODEL_PATH, NOTES_FILE } from "./noteModel.ts"
import {
  HandChartRunnerArgsJson,
  type ListenRunnerArgs,
  ListenRunnerArgsJson,
  NoteRunnerArgsJson,
  RunnerArgsJson
} from "./runnerArgs.ts"
import {
  initialState,
  nextJob,
  type PrepState,
  progressOf,
  sameStatuses,
  spareBytes,
  statusesFor,
  statusesOf,
  withPrep
} from "./status.ts"

/*
 * Karaoke tracks: each queued song's instrumental and its vocals, separated
 * by HT-Demucs (`runner.ts`) and kept on disk (`cache.ts`). The singer
 * queue drives it: its songs download ahead (the prefetcher), and as each
 * one lands (`afterDownload`), one worker separates them in queue order, one
 * song at a time, on the GPU when there is one, and charts each one's
 * melody and word timing (`charts.ts`). Between songs it works out each
 * separated song's show (`../show/`), the TV's visuals' cues, in the same
 * queue order, so the next song up has one first. Every change to a queued
 * song's prep status is pushed to `statuses`; the session (`Session.ts`)
 * sends it with the queue on `GET /queue/events`, and holds a song's turn
 * until its backing track is ready.
 *
 * Without the model (never exported, or a broken export) every song reads
 * `Unavailable` and plays with its original vocals.
 */

/** The longest one song's separation may take: a 15-minute song on a busy CPU. */
const RUN_TIMEOUT = Duration.minutes(40)
const MAX_SECONDS = 15 * 60
/** Without the model, it is looked for again after this long (on a queue change). */
const MODEL_RETRY_MS = 60 * 1000
/**
 * The memory the box must have free before a song starts: a run of a
 * four-minute song peaks at about 3 GB on the CPU, 1.5 GB with a GPU.
 */
const DEFAULT_MIN_FREE_BYTES = 3 * 1024 * 1024 * 1024
const MEMORY_POLL = Duration.seconds(15)
/** Four threads measured as fast as more, and leave the box room. */
const DEFAULT_THREADS = 4
const NVIDIA_SMI_TIMEOUT = Duration.seconds(10)
/** Log lines of a failed run kept for its error. */
const LOG_LINES = 20

export class KaraokePrep extends Context.Service<
  KaraokePrep,
  {
    /** Each queued song's prep status, by video id: now, then again after every change. */
    readonly statuses: Stream.Stream<ReadonlyMap<string, PrepStatus>>
    /**
     * The queue with each entry's prep status now. A song the worker hasn't
     * seen queued yet reads `Downloading` (or `Unavailable`) until it has.
     */
    readonly annotate: (entries: ReadonlyArray<QueueEntry>) => Effect.Effect<ReadonlyArray<QueueEntry>>
    /** The prefetcher has the song on disk: it can be separated. */
    readonly afterDownload: (videoId: string) => Effect.Effect<void>
    /** The prefetcher could not download the song. */
    readonly downloadFailed: (videoId: string, message: string) => Effect.Effect<void>
    /** A made track's file, when the song has one. */
    readonly file: (videoId: string, part: KaraokePart) => Effect.Effect<Option.Option<TrackFile>>
    /** A made track's chart, in the song's own key, when the song has one. */
    readonly chart: (videoId: string) => Effect.Effect<Option.Option<SongChart>>
    /** A made track's show, when it has one (`../show/`). */
    readonly show: (videoId: SongId) => Effect.Effect<Option.Option<Show>>
  }
>()("karaoke/KaraokePrep") {
  /** No separation: no statuses and no tracks, and the queue as it is. For tests and in-process servers. */
  static readonly layerNone = Layer.succeed(KaraokePrep)(
    KaraokePrep.of({
      statuses: Stream.make(new Map()),
      annotate: Effect.succeed,
      afterDownload: () => Effect.void,
      downloadFailed: () => Effect.void,
      file: () => Effect.succeedNone,
      chart: () => Effect.succeedNone,
      show: () => Effect.succeedNone
    })
  )
}

class SeparationError extends Schema.TaggedError<SeparationError>()("SeparationError", {
  message: Schema.String
}) {}

const encodeRunnerArgs = Schema.encodeSync(RunnerArgsJson)
const encodeShowRunnerArgs = Schema.encodeSync(ShowRunnerArgsJson)
const encodeListenRunnerArgs = Schema.encodeSync(ListenRunnerArgsJson)
const encodeNoteRunnerArgs = Schema.encodeSync(NoteRunnerArgsJson)
const encodeHandChartRunnerArgs = Schema.encodeSync(HandChartRunnerArgsJson)
const decodeVerdict = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.toCodecJson(HandChartVerdict)))
/** The hand-made chart being tried for a song, and what the runner made of it. */
const HAND_CHART_FILE = "hand-chart.txt"
const HAND_VERDICT_FILE = "hand-chart.json"
/** The longest lining up a hand-made chart may take: a few seconds, more on a busy box. */
const HAND_CHART_TIMEOUT = Duration.minutes(2)
/** The longest tracking one song's pitch again may take: seconds, but a busy box can stretch it. */
const REPITCH_TIMEOUT = Duration.minutes(5)
/** The longest hearing a song's notes may take: a second or two, more on a busy box. */
const HEAR_NOTES_TIMEOUT = Duration.minutes(2)
const decodeAnalysis = Schema.decodeUnknownEffect(AnalysisJson)

/** `known` with each fact's song added or dropped by `has`. */
const refreshed = <F extends { readonly videoId: string }>(
  known: ReadonlySet<string>,
  facts: ReadonlyArray<F>,
  has: (fact: F) => boolean
): ReadonlySet<string> => {
  const next = new Set(known)
  for (const fact of facts) {
    if (has(fact)) next.add(fact.videoId)
    else next.delete(fact.videoId)
  }
  return next
}

/**
 * The CUDA and cuDNN libraries in `KARAOKE_CUDA_DIR`, as
 * `scripts/install-karaoke-cuda.sh` lays them out: `nvidia/<library>/lib`.
 */
const cudaLibraryPath = (fs: FileSystem.FileSystem, path: Path.Path, directory: string) =>
  fs.readDirectory(path.join(directory, "nvidia")).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(Arr.sort(names, Order.String), (name) => {
        const lib = path.join(directory, "nvidia", name, "lib")
        return fs.exists(lib).pipe(
          Effect.map((exists) => (exists ? [lib] : [])),
          Effect.orElseSucceed(() => [])
        )
      })
    ),
    Effect.map(Arr.flatten),
    Effect.orElseSucceed((): ReadonlyArray<string> => [])
  )

export const KaraokePrepLive = Layer.effect(KaraokePrep)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const store = yield* AudioStore
    const queue = yield* Queue
    const lyrics = yield* ChartLyrics
    const handCharts = yield* HandCharts
    const jobs = yield* KaraokeJobs

    const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
    const directory = path.resolve(dataDir, "karaoke")
    const modelPath = path.resolve(
      yield* Config.String("KARAOKE_MODEL_PATH").pipe(
        Config.withDefault(path.join(dataDir, "models", KARAOKE_MODEL.fileName))
      )
    )
    // A path asked for is used as it is; else "large" in the models folder, or "base" until it is exported.
    const alignModelPath = Option.map(yield* Config.option(Config.String("KARAOKE_ALIGN_MODEL_PATH")), (asked) =>
      path.resolve(asked)
    )
    const modelsDir = path.resolve(dataDir, "models")
    const pitchModelPath = path.resolve(
      yield* Config.String("KARAOKE_PITCH_MODEL_PATH").pipe(
        Config.withDefault(path.join(dataDir, "models", PITCH_MODEL.fileName))
      )
    )
    const stemsModelPath = path.resolve(
      yield* Config.String("KARAOKE_STEMS_MODEL_PATH").pipe(
        Config.withDefault(path.join(dataDir, "models", STEMS_MODEL.fileName))
      )
    )
    const beatsModelPath = path.resolve(
      yield* Config.String("KARAOKE_BEATS_MODEL_PATH").pipe(
        Config.withDefault(path.join(dataDir, "models", BEATS_MODEL.fileName))
      )
    )
    const maxBytes = yield* Config.Number("KARAOKE_CACHE_MAX_BYTES").pipe(
      // No limit unless one is set: a made track (about 10 MB a song) is kept for good.
      Config.withDefault(Number.POSITIVE_INFINITY)
    )
    const minFreeBytes = yield* Config.Number("KARAOKE_MIN_FREE_BYTES").pipe(Config.withDefault(DEFAULT_MIN_FREE_BYTES))
    const threads = yield* Config.Int("KARAOKE_THREADS").pipe(Config.withDefault(DEFAULT_THREADS))
    const ffmpeg = yield* Config.String("FFMPEG_PATH").pipe(Config.withDefault("ffmpeg"))
    const deviceText = yield* Config.String("KARAOKE_DEVICE").pipe(Config.withDefault("auto"))
    const cudaDir = yield* Config.option(Config.String("KARAOKE_CUDA_DIR"))

    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
    const cache = makeKaraokeCache(fs, path, directory, maxBytes)
    // Tracks a server that is gone left half made (a server still stopping finishes with its own).
    yield* cache.dropStrays

    // DEVICE

    const setting: DeviceSetting = yield* Option.match(parseDeviceSetting(deviceText), {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.as(
          Effect.logWarning(
            `Invalid KARAOKE_DEVICE="${deviceText}" (expected auto, cpu, cuda or cuda:<n>); using auto`
          ),
          "auto" as const
        )
    })
    const gpus =
      setting === "cpu"
        ? []
        : yield* spawner.string(ChildProcess.make("nvidia-smi", NVIDIA_SMI_ARGS)).pipe(
            Effect.timeout(NVIDIA_SMI_TIMEOUT),
            Effect.map(parseGpus),
            Effect.orElseSucceed(() => [])
          )
    const picked: Device = pickDevice(setting, gpus)
    // A GPU is no use without onnxruntime-node's CUDA provider: say so, and how to get it, rather than fall back each song.
    const provider = Option.map(onnxRuntimeFolder(), cudaProviderPath)
    const hasProvider =
      picked._tag === "Cpu" ||
      !hasCudaBuild() ||
      (Option.isSome(provider) && (yield* fs.exists(provider.value).pipe(Effect.orElseSucceed(() => false))))
    if (!hasProvider) {
      yield* Effect.logWarning(
        `${deviceLabel(picked)} is there, but onnxruntime-node's CUDA execution provider is not ` +
          `(${Option.getOrElse(provider, () => CUDA_PROVIDER_LIBRARY)}), so vocal separation runs on the CPU. ` +
          `Install it with \`${CUDA_PROVIDER_FIX}\` from the repository root and restart.`
      )
    }
    const device: Device = hasProvider ? picked : { _tag: "Cpu" }
    const libraryPath = Option.isSome(cudaDir) ? yield* cudaLibraryPath(fs, path, cudaDir.value) : []
    const runnerEnv: Record<string, string> = {
      // Number GPUs as nvidia-smi does, so `cuda:<n>` means the same card.
      CUDA_DEVICE_ORDER: "PCI_BUS_ID",
      ...(libraryPath.length > 0
        ? {
            LD_LIBRARY_PATH: [...libraryPath, ...(process.env.LD_LIBRARY_PATH ?? "").split(":")]
              .filter((dir) => dir !== "")
              .join(":")
          }
        : {})
    }
    const gpuName = device._tag === "Cuda" ? gpus.find((gpu) => gpu.index === device.deviceId)?.name : undefined
    yield* Effect.logInfo(
      `Vocal separation runs on ${deviceLabel(device)}${gpuName === undefined ? "" : ` (${gpuName})`}` +
        (device._tag === "Cuda" && libraryPath.length === 0
          ? "; KARAOKE_CUDA_DIR is not set, so CUDA libraries come from the system"
          : "")
    )

    // STATE

    const state = yield* SubscriptionRef.make<PrepState>(initialState)
    const wake = yield* EffectQueue.sliding<void>(1)
    const update = (f: (current: PrepState) => PrepState) => SubscriptionRef.update(state, f)
    const signal = EffectQueue.offer(wake, undefined)
    let modelCheckedAt = Number.NEGATIVE_INFINITY

    const refreshModel = Effect.gen(function* () {
      const current = (yield* SubscriptionRef.get(state)).model
      if (current._tag === "Ready" || Date.now() - modelCheckedAt < MODEL_RETRY_MS) return
      modelCheckedAt = Date.now()
      const checked = yield* Effect.result(checkModel(fs, modelPath))
      if (checked._tag === "Success") {
        yield* Effect.logInfo("Vocal separation model found", checked.success)
        yield* update((s) => ({ ...s, model: { _tag: "Ready", path: checked.success } }))
      } else {
        if (current._tag !== "Missing") yield* Effect.logWarning(checked.failure.message)
        yield* update((s) => ({ ...s, model: { _tag: "Missing", message: checked.failure.message } }))
      }
    })

    /** The show's models, when both are there; looked for again as the model is. */
    let showModels: { readonly stems: string; readonly beats: string } | undefined
    let showModelsCheckedAt = Number.NEGATIVE_INFINITY
    let showModelsMissingLogged = false
    const refreshShowModels = Effect.gen(function* () {
      if (showModels !== undefined || Date.now() - showModelsCheckedAt < MODEL_RETRY_MS) return
      showModelsCheckedAt = Date.now()
      const checked = yield* Effect.result(checkShowModels(fs, { stems: stemsModelPath, beats: beatsModelPath }))
      if (checked._tag === "Success") {
        showModels = checked.success
        yield* Effect.logInfo("The show's models found", checked.success)
      } else if (!showModelsMissingLogged) {
        showModelsMissingLogged = true
        yield* Effect.logWarning(`${checked.failure.message}. Songs get no show; the TV's visuals follow the sound`)
      }
    })

    const hasShow = (videoId: string) =>
      Effect.map(cache.readText(videoId, SHOW_FILE), (text) => Option.isSome(Option.flatMap(text, keptAnalysis)))

    /** The alignment model that heard a made track's letters; none when it has none. */
    const heardByOf = (videoId: string) =>
      Effect.map(cache.readText(videoId, LETTERS_FILE), (text) => Option.flatMap(text, lettersModelOf))

    /** `heardBy` with these songs' models, or without them where they have none. */
    const withHeard = (
      heardBy: ReadonlyMap<string, string>,
      facts: ReadonlyArray<{ readonly videoId: string; readonly heardBy: Option.Option<string> }>
    ) => {
      const next = new Map(heardBy)
      for (const fact of facts) {
        if (Option.isSome(fact.heardBy)) next.set(fact.videoId, fact.heardBy.value)
        else next.delete(fact.videoId)
      }
      return next
    }

    const onQueue = (videoIds: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const known = yield* SubscriptionRef.get(state)
        const fresh = Arr.filter(videoIds, (videoId) => !known.queue.includes(videoId))
        // A song that comes back to the queue may have lost its track or audio since.
        const facts = yield* Effect.forEach(fresh, (videoId) =>
          Effect.all({
            videoId: Effect.succeed(videoId),
            isReady: cache.isReady(videoId),
            isStored: store.isStored(videoId),
            isShown: hasShow(videoId),
            heardBy: heardByOf(videoId)
          })
        )
        yield* update((s) => ({
          ...s,
          queue: videoIds,
          ready: refreshed(s.ready, facts, (f) => f.isReady),
          stored: refreshed(s.stored, facts, (f) => f.isStored),
          shown: refreshed(s.shown, facts, (f) => f.isShown),
          heardBy: withHeard(s.heardBy, facts)
        }))
        yield* refreshModel
        yield* refreshShowModels
        yield* signal
      })

    // SEPARATING

    /** Waits until the box can spare the runner's memory. */
    const roomToRun = Effect.gen(function* () {
      let isLogged = false
      while (true) {
        const spare = yield* fs.readFileString("/proc/meminfo").pipe(
          Effect.map(spareBytes),
          Effect.orElseSucceed(() => Option.none<number>())
        )
        if (Option.isNone(spare) || spare.value >= minFreeBytes) return
        if (!isLogged) {
          yield* Effect.logInfo(
            `Vocal separation waits for memory: ${Math.round(spare.value / 2 ** 20)} MB to spare, ${Math.round(minFreeBytes / 2 ** 20)} MB needed`
          )
          isLogged = true
        }
        yield* Effect.sleep(MEMORY_POLL)
      }
    })

    let alignMissingLogged = false
    /** The alignment model, when it is there; said once when it isn't. */
    const alignModelNow = Effect.gen(function* () {
      const checked = yield* Effect.result(
        Option.match(alignModelPath, {
          onSome: (asked) => checkAlignModel(fs, asked),
          onNone: () => findAlignModel(fs, modelsDir)
        })
      )
      if (checked._tag === "Success") {
        alignMissingLogged = false
        return checked.success
      }
      if (!alignMissingLogged) {
        alignMissingLogged = true
        yield* Effect.logWarning(`${checked.failure.message}. Lyrics are timed from LRCLIB and the notes alone`)
      }
      return undefined as AlignModel | undefined
    })

    /** The pitch model, when it is there or can be downloaded now; tried again a minute after it couldn't. */
    let pitchModelTriedAt = Number.NEGATIVE_INFINITY
    let pitchMissingLogged = false
    const pitchModelNow = Effect.gen(function* () {
      if (Date.now() - pitchModelTriedAt < MODEL_RETRY_MS) return undefined
      const checked = yield* Effect.result(ensurePitchModel(fs, pitchModelPath))
      if (checked._tag === "Success") {
        pitchMissingLogged = false
        return checked.success
      }
      pitchModelTriedAt = Date.now()
      if (!pitchMissingLogged) {
        pitchMissingLogged = true
        yield* Effect.logWarning(`${checked.failure.message}. The vocals' pitch is tracked with YIN`)
      }
      return undefined
    })

    /**
     * Hears a made track's kept vocals again, with the pitch model and/or
     * the alignment model, in a process of its own (`listenRunner.ts`).
     */
    const listen = (
      videoId: string,
      models: Pick<ListenRunnerArgs, "pitch" | "letters">,
      timeout: Duration.Duration,
      span: string
    ) =>
      Effect.gen(function* () {
        const runner = fileURLToPath(new URL("./listenRunner.ts", import.meta.url))
        const args = encodeListenRunnerArgs({
          ...models,
          vocals: path.join(directory, videoId, "vocals.m4a"),
          ffmpeg,
          device,
          threads,
          maxSeconds: MAX_SECONDS
        })
        const handle = yield* spawner.spawn(
          ChildProcess.make("nice", ["-n", "19", process.execPath, runner, args], {
            env: runnerEnv,
            extendEnv: true,
            forceKillAfter: KILL_GRACE
          })
        )
        const [log, exitCode] = yield* Effect.all(
          [handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode, Stream.runDrain(handle.stdout)],
          { concurrency: "unbounded" }
        )
        if (exitCode !== 0) return yield* Effect.fail(`exit ${exitCode}: ${log.trim().slice(-300)}`)
      }).pipe(
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(error.message)),
        Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail("it took too long") }),
        Effect.withSpan(span, { attributes: { videoId } })
      )

    /** Tracks a made track's vocals again with the pitch model. */
    const repitch = (videoId: string) =>
      Effect.gen(function* () {
        const pitchModel = yield* pitchModelNow
        if (pitchModel === undefined) return yield* Effect.fail("There is no pitch model")
        yield* listen(
          videoId,
          { pitch: { model: pitchModel, out: path.join(directory, videoId, PITCH_FILE) } },
          REPITCH_TIMEOUT,
          "KaraokePrep.repitch"
        )
        yield* Effect.logInfo("Tracked the vocals' pitch again with SwiftF0", videoId)
      })

    /** Runs one of the small runners (`<name>.ts` here) at low priority, in a process of its own. */
    const runQuietly = (name: string, args: string) =>
      Effect.gen(function* () {
        const runner = fileURLToPath(new URL(`./${name}`, import.meta.url))
        const handle = yield* spawner.spawn(
          ChildProcess.make("nice", ["-n", "19", process.execPath, runner, args], {
            env: runnerEnv,
            extendEnv: true,
            forceKillAfter: KILL_GRACE
          })
        )
        const [log, exitCode] = yield* Effect.all(
          [handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode, Stream.runDrain(handle.stdout)],
          { concurrency: "unbounded" }
        )
        if (exitCode !== 0) return yield* Effect.fail(`exit ${exitCode}: ${log.trim().slice(-300)}`)
      }).pipe(
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(error.message))
      )

    /** Hears a made track's notes with the note model, in a process of its own (`noteRunner.ts`). */
    const hearNotes = (videoId: string) =>
      runQuietly(
        "noteRunner.ts",
        encodeNoteRunnerArgs({
          model: NOTE_MODEL_PATH,
          pitch: path.join(directory, videoId, PITCH_FILE),
          letters: path.join(directory, videoId, LETTERS_FILE),
          out: path.join(directory, videoId, NOTES_FILE),
          threads
        })
      ).pipe(
        Effect.timeoutOrElse({ duration: HEAR_NOTES_TIMEOUT, orElse: () => Effect.fail("it took too long") }),
        Effect.withSpan("KaraokePrep.hearNotes", { attributes: { videoId } })
      )

    /**
     * The song's chart from the first hand-made chart that fits it, lined up
     * and judged in a process of its own (`handChartRunner.ts`); none when no
     * chart may be the song or none fits. Fails only when the charts couldn't
     * be looked up.
     */
    const handChart = (videoId: string) =>
      Effect.gen(function* () {
        for (const { entry, text } of yield* handCharts.candidates(videoId)) {
          const judged = yield* Effect.gen(function* () {
            yield* cache.writeText(videoId, HAND_CHART_FILE, text)
            yield* runQuietly(
              "handChartRunner.ts",
              encodeHandChartRunnerArgs({
                pitch: path.join(directory, videoId, PITCH_FILE),
                chart: path.join(directory, videoId, HAND_CHART_FILE),
                out: path.join(directory, videoId, HAND_VERDICT_FILE)
              })
            ).pipe(
              Effect.timeoutOrElse({ duration: HAND_CHART_TIMEOUT, orElse: () => Effect.fail("it took too long") })
            )
            const verdict = Option.flatMap(yield* cache.readText(videoId, HAND_VERDICT_FILE), decodeVerdict)
            if (Option.isNone(verdict)) return yield* Effect.fail("it answered nothing readable")
            return verdict.value
          }).pipe(Effect.result)
          if (Result.isFailure(judged)) {
            yield* Effect.logWarning("Couldn't line up a hand-made chart", videoId, entry.id, judged.failure)
          } else if (judged.success._tag === "Fits") {
            yield* Effect.logInfo("Charted from a hand-made chart", videoId, entry.id)
            return Option.some<SongChart>(judged.success.chart)
          } else {
            yield* Effect.logInfo("A hand-made chart doesn't fit this copy", videoId, entry.id, judged.success.reason)
          }
        }
        return Option.none<SongChart>()
      }).pipe(Effect.withSpan("KaraokePrep.handChart", { attributes: { videoId } }))

    const charts = makeChartStore(cache, lyrics.lines, () => Date.now(), repitch, hearNotes, handChart)

    const setProgress = (videoId: string, progress: number) =>
      update((s) => ({ ...s, working: Option.some({ videoId, progress }) }))

    /** Runs the runner in its own process at the lowest priority; answers the device it used. */
    const runSeparation = (videoId: string, model: string, song: string) =>
      Effect.gen(function* () {
        const runner = fileURLToPath(new URL("./runner.ts", import.meta.url))
        const alignModel = yield* alignModelNow
        const pitchModel = yield* pitchModelNow
        const args = encodeRunnerArgs({
          model,
          ...(alignModel === undefined ? {} : { alignModel: alignModel.path, alignModelName: alignModel.name }),
          ...(pitchModel === undefined ? {} : { pitchModel }),
          song,
          outDir: cache.partFolder(videoId),
          ffmpeg,
          device,
          threads,
          maxSeconds: MAX_SECONDS
        })
        const handle = yield* spawner.spawn(
          ChildProcess.make("nice", ["-n", "19", process.execPath, runner, args], {
            env: runnerEnv,
            extendEnv: true,
            // Stopped with the server: the runner and its ffmpeg get SIGTERM when the job is interrupted, and SIGKILL if they linger.
            forceKillAfter: KILL_GRACE
          })
        )
        const log: Array<string> = []
        let used = deviceLabel(device)
        const onLine = (line: string) =>
          Option.match(progressOf(line), {
            onSome: (progress) => setProgress(videoId, progress),
            onNone: () =>
              Effect.gen(function* () {
                if (line.startsWith("device ")) {
                  used = line.slice("device ".length).trim()
                } else if (line.startsWith("unaligned ")) {
                  yield* Effect.logWarning(
                    "The lyrics will be timed without the vocals' letters",
                    line.slice("unaligned ".length)
                  )
                } else if (line.startsWith("unpitched ")) {
                  yield* Effect.logWarning(
                    "The vocals' pitch was tracked with YIN: the pitch model failed",
                    line.slice("unpitched ".length)
                  )
                } else if (line.startsWith("fallback ")) {
                  yield* Effect.logWarning("Vocal separation fell back to the CPU", line.slice("fallback ".length))
                } else if (line.trim() !== "") {
                  log.push(line)
                  if (log.length > LOG_LINES) log.shift()
                }
              })
          })
        const [, exitCode] = yield* Effect.all(
          [
            handle.stderr.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLine)),
            handle.exitCode,
            Stream.runDrain(handle.stdout)
          ],
          { concurrency: "unbounded" }
        )
        if (exitCode !== 0) {
          return yield* new SeparationError({
            message: `Separating the vocals failed (exit ${exitCode}): ${log.join("\n").trim().slice(-300)}`
          })
        }
        return used
      }).pipe(
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(new SeparationError({ message: error.message }))),
        Effect.timeoutOrElse({
          duration: RUN_TIMEOUT,
          orElse: () => Effect.fail(new SeparationError({ message: "Separating the vocals took too long" }))
        })
      )

    const separate = (videoId: string, model: string) =>
      Effect.gen(function* () {
        const started = Date.now()
        const song = yield* store
          .ensure(videoId)
          .pipe(
            Effect.mapError((error) => new SeparationError({ message: `The song's audio is gone: ${error.message}` }))
          )
        // Key changes take turns with separation (`KaraokeJobs`).
        const used = yield* jobs.run(
          Effect.gen(function* () {
            yield* roomToRun
            yield* cache.dropPart(videoId)
            yield* fs
              .makeDirectory(cache.partFolder(videoId), { recursive: true })
              .pipe(Effect.mapError((error) => new SeparationError({ message: error.message })))
            yield* setProgress(videoId, 0)
            return yield* runSeparation(videoId, model, song)
          })
        )
        yield* cache
          .keep(videoId, Date.now(), used)
          .pipe(Effect.mapError((message) => new SeparationError({ message })))
        // Charted before it reads ready, so the TV finds the chart with the song.
        const chart = yield* charts.chart(videoId)
        if (Option.isSome(chart)) {
          yield* Effect.logInfo(
            `Charted ${chart.value.notes.length} notes and ${chart.value.lines.length} lines of lyrics`,
            videoId
          )
        }
        // A new track's folder has no show yet.
        const heardBy = yield* heardByOf(videoId)
        yield* update((s) => ({
          ...s,
          ready: new Set([...s.ready, videoId]),
          shown: new Set(Arr.filter([...s.shown], (id) => id !== videoId)),
          heardBy: withHeard(s.heardBy, [{ videoId, heardBy }])
        }))
        yield* Effect.logInfo(
          `Separated the vocals in ${Math.round((Date.now() - started) / 1000)} s on ${used}`,
          videoId
        )
        const { queue: queued } = yield* SubscriptionRef.get(state)
        const evicted = yield* cache.evict(new Set(queued))
        yield* update((s) => ({
          ...s,
          ready: new Set(Arr.filter([...s.ready], (id) => !evicted.includes(id))),
          shown: new Set(Arr.filter([...s.shown], (id) => !evicted.includes(id)))
        }))
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // Another server process (one stopping as this one started) may have made it.
            if (yield* cache.isReady(videoId)) {
              yield* Effect.logInfo("The vocals were separated after all", videoId, error.message)
              yield* update((s) => ({ ...s, ready: new Set([...s.ready, videoId]) }))
              return
            }
            yield* Effect.logWarning("Separating the vocals failed", videoId, error.message)
            yield* update((s) => ({
              ...s,
              failures: new Map([
                ...s.failures,
                [videoId, { kind: "Separation", message: error.message, at: Date.now() }]
              ])
            }))
          })
        ),
        Effect.ensuring(
          Effect.andThen(
            cache.dropPart(videoId),
            update((s) => ({ ...s, working: Option.none() }))
          )
        ),
        Effect.withSpan("KaraokePrep.separate", { attributes: { videoId } })
      )

    // SHOWS

    /** Runs the show runner in its own process at the lowest priority; answers the analysis and the device it used. */
    const runShow = (models: { readonly stems: string; readonly beats: string }, song: string) =>
      Effect.gen(function* () {
        const runner = fileURLToPath(new URL("../show/runner.ts", import.meta.url))
        const args = encodeShowRunnerArgs({
          stemsModel: models.stems,
          beatsModel: models.beats,
          song,
          ffmpeg,
          device,
          threads,
          maxSeconds: MAX_SECONDS
        })
        const handle = yield* spawner.spawn(
          ChildProcess.make("nice", ["-n", "19", process.execPath, runner, args], {
            env: runnerEnv,
            extendEnv: true,
            // Stopped with the server, as the separation runner is.
            forceKillAfter: KILL_GRACE
          })
        )
        const log: Array<string> = []
        let used = deviceLabel(device)
        const onLine = (line: string) =>
          Effect.sync(() => {
            if (line.startsWith("device ")) used = line.slice("device ".length).trim()
            else if (!line.startsWith("progress ") && line.trim() !== "") {
              log.push(line)
              if (log.length > LOG_LINES) log.shift()
            }
          })
        const [, output, exitCode] = yield* Effect.all(
          [
            handle.stderr.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLine)),
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode
          ],
          { concurrency: "unbounded" }
        )
        if (exitCode !== 0) {
          return yield* new SeparationError({
            message: `Working out the show failed (exit ${exitCode}): ${log.join("\n").trim().slice(-300)}`
          })
        }
        const analysis = yield* decodeAnalysis(output).pipe(
          Effect.mapError(() => new SeparationError({ message: "The show runner answered no show" }))
        )
        return { analysis, used }
      }).pipe(
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(new SeparationError({ message: error.message }))),
        Effect.timeoutOrElse({
          duration: RUN_TIMEOUT,
          orElse: () => Effect.fail(new SeparationError({ message: "Working out the show took too long" }))
        })
      )

    const makeShow = (videoId: string, models: { readonly stems: string; readonly beats: string }) =>
      Effect.gen(function* () {
        const started = Date.now()
        const song = yield* store
          .ensure(videoId)
          .pipe(
            Effect.mapError((error) => new SeparationError({ message: `The song's audio is gone: ${error.message}` }))
          )
        const { analysis, used } = yield* jobs.run(Effect.andThen(roomToRun, runShow(models, song)))
        yield* cache
          .writeText(videoId, SHOW_FILE, showText(analysis, used, Date.now()))
          .pipe(Effect.mapError((message) => new SeparationError({ message })))
        yield* update((s) => ({ ...s, shown: new Set([...s.shown, videoId]) }))
        yield* Effect.logInfo(
          `Worked out the show (${analysis.beats.length} beats, ${analysis.hits.length} hits) in ${Math.round((Date.now() - started) / 1000)} s on ${used}`,
          videoId
        )
      }).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            Effect.logWarning("Working out the show failed", videoId, error.message),
            update((s) => ({ ...s, showFailures: new Map([...s.showFailures, [videoId, Date.now()]]) }))
          )
        ),
        Effect.withSpan("KaraokePrep.show", { attributes: { videoId } })
      )

    // HEARING AGAIN

    /**
     * Hears a made track's letters again with the alignment model there now,
     * and charts it again with them: for a song an older model heard (or that
     * was separated without one). The song stays singable throughout; its
     * old chart is answered until the new one is kept.
     */
    const relisten = (videoId: string, alignModel: AlignModel) =>
      Effect.gen(function* () {
        const started = Date.now()
        yield* jobs.run(
          Effect.andThen(
            roomToRun,
            listen(
              videoId,
              {
                letters: {
                  model: alignModel.path,
                  name: alignModel.name,
                  out: path.join(directory, videoId, LETTERS_FILE)
                }
              },
              RUN_TIMEOUT,
              "KaraokePrep.relisten"
            )
          )
        )
        yield* charts.remake(videoId)
        yield* update((s) => ({ ...s, heardBy: new Map([...s.heardBy, [videoId, alignModel.name]]) }))
        yield* Effect.logInfo(
          `Heard the vocals' letters again with ${alignModel.name} in ${Math.round((Date.now() - started) / 1000)} s`,
          videoId
        )
      }).pipe(
        Effect.catch((message) =>
          Effect.andThen(
            Effect.logWarning("Hearing the vocals' letters again failed", videoId, message),
            update((s) => ({ ...s, listenFailures: new Map([...s.listenFailures, [videoId, Date.now()]]) }))
          )
        )
      )

    const work = Effect.gen(function* () {
      const current = yield* SubscriptionRef.get(state)
      yield* refreshShowModels
      const models = showModels
      const alignModel = yield* alignModelNow
      const maybeJob = nextJob(current, Date.now(), models !== undefined, alignModel?.name)
      if (Option.isNone(maybeJob)) {
        yield* EffectQueue.take(wake)
        return
      }
      const job = maybeJob.value
      if (job._tag === "Listen" && alignModel !== undefined) {
        yield* relisten(job.videoId, alignModel)
      } else if (job._tag === "Show" && models !== undefined) {
        yield* makeShow(job.videoId, models)
      } else if (job._tag === "Separate" && current.model._tag === "Ready") {
        yield* separate(job.videoId, current.model.path)
      }
    })

    yield* Effect.forkScoped(Effect.forever(work))
    // Start now, so the subscription exists before the layer finishes building.
    yield* queue.changes.pipe(
      Stream.runForEach((entries) => onQueue(queueVideoIds(entries))),
      Effect.forkScoped({ startImmediately: true })
    )
    yield* Effect.flatMap(queue.list, (entries) => onQueue(queueVideoIds(entries)))

    const toStatuses = (s: PrepState) => statusesOf(s, Date.now())
    const statuses = SubscriptionRef.changes(state).pipe(Stream.map(toStatuses), Stream.changesWith(sameStatuses))

    return KaraokePrep.of({
      statuses,
      annotate: (entries) =>
        Effect.map(SubscriptionRef.get(state), (s) =>
          withPrep(
            entries,
            statusesFor(
              s,
              Arr.map(entries, (entry) => entry.song.videoId),
              Date.now()
            )
          )
        ),
      afterDownload: (videoId) =>
        Effect.andThen(
          update((s) => {
            // A download that failed before has worked now; a failed separation stays failed.
            const failures = new Map(s.failures)
            if (failures.get(videoId)?.kind === "Download") failures.delete(videoId)
            return { ...s, stored: new Set([...s.stored, videoId]), failures }
          }),
          signal
        ),
      downloadFailed: (videoId, message) =>
        update((s) =>
          s.queue.includes(videoId)
            ? {
                ...s,
                failures: new Map([
                  ...s.failures,
                  [videoId, { kind: "Download", message: `Downloading failed: ${message}`, at: Date.now() }]
                ])
              }
            : s
        ),
      file: (videoId, part) => cache.file(videoId, part),
      chart: charts.chart,
      show: (videoId) =>
        Effect.gen(function* () {
          const analysis = Option.flatMap(yield* cache.readText(videoId, SHOW_FILE), keptAnalysis)
          if (Option.isNone(analysis)) return Option.none<Show>()
          const chart = yield* charts.chart(videoId)
          const lines = Option.match(chart, { onNone: () => [], onSome: (c) => c.lines })
          const title = yield* lyrics.title(videoId)
          return Option.some(composeShow(videoId, analysis.value, lines, Option.getOrUndefined(title)))
        })
    })
  })
)
