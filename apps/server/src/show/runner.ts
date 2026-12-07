import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, Schema } from "effect"
import * as ort from "onnxruntime-node"
import { decodeStereo, resampleMono } from "../karaoke/ffmpeg.ts"
import { errorMessage, makeRunModel, openSession, RunnerError, report } from "../karaoke/onnx.ts"
import { SAMPLE_RATE, type Stereo, separate } from "../karaoke/separate.ts"
import { makeStft } from "../karaoke/stft.ts"
import { AnalysisJson, analysisOf } from "./analysis.ts"
import { BEAT_BINS, BEAT_CHUNK, BEAT_SAMPLE_RATE, findBeats } from "./beats.ts"
import { CHROMA_RATE, SHOW_RATE, showFeatures } from "./features.ts"
import { ShowRunnerArgsJson } from "./runnerArgs.ts"

/*
 * Works out one song's show, in a process of its own (the server starts it
 * under `nice`, as the separation runner):
 *
 *   node runner.ts '<ShowRunnerArgs as JSON>'
 *
 * ffmpeg decodes the song; HT-Demucs splits it into its four stems (drums,
 * bass, other, vocals), whose energy and hits are read off them
 * (`features.ts`); Beat This! finds its beats and downbeats in the mix
 * (`beats.ts`). Both run on the GPU when given one, else the CPU. The
 * analysis is printed on stdout as JSON (`ShowAnalysis`). It reports on
 * stderr as the separation runner does: `device <cpu|cuda:n>`, `progress
 * <done> <total>` and `fallback <reason>`.
 */

const encodeAnalysis = Schema.encodeSync(AnalysisJson)

/** The stems' mono mixes, in the model's order. */
const monoStems = (stems: ReadonlyArray<Stereo>) => {
  const mono = stems.map((stem) => {
    const out = new Float32Array(stem.left.length)
    for (let i = 0; i < out.length; i++) out[i] = 0.5 * ((stem.left[i] ?? 0) + (stem.right[i] ?? 0))
    return out
  })
  const [drums, bass, other, vocals] = mono
  if (drums === undefined || bass === undefined || other === undefined || vocals === undefined) {
    throw new Error("The stems model answered fewer than four stems")
  }
  return { drums, bass, other, vocals }
}

const program = Effect.gen(function* () {
  const raw = process.argv[2] ?? ""
  const args = yield* Schema.decodeUnknownEffect(ShowRunnerArgsJson)(raw).pipe(
    Effect.mapError(() => new RunnerError({ message: "Usage: node runner.ts '<ShowRunnerArgs JSON>'" }))
  )
  const song = yield* decodeStereo(args.ffmpeg, args.song, args.maxSeconds, SAMPLE_RATE)
  if (song.left.length < SAMPLE_RATE) return yield* new RunnerError({ message: "The song is under a second long" })

  // The beats first: the stems' memory is better spent once the song's own copy is not needed.
  const forBeats = yield* resampleMono(args.ffmpeg, song.left, song.right, SAMPLE_RATE, BEAT_SAMPLE_RATE)
  const { beats, downbeats } = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* openSession(args.beatsModel, "beat model", args.device, args.threads)
      return yield* Effect.tryPromise({
        try: () =>
          findBeats(forBeats, async (magnitude) => {
            const outputs = await session.run({
              magnitude: new ort.Tensor("float32", magnitude, [1, BEAT_CHUNK, BEAT_BINS])
            })
            const beat = outputs.beat?.data
            const downbeat = outputs.downbeat?.data
            if (!(beat instanceof Float32Array) || !(downbeat instanceof Float32Array)) {
              throw new Error("The beat model answered no beats")
            }
            return { beat, downbeat }
          }),
        catch: (cause) => new RunnerError({ message: `Finding the beats failed: ${errorMessage(cause)}` })
      })
    })
  )

  const model = yield* makeRunModel(args.stemsModel, args.device, args.threads)
  const stems = yield* Effect.tryPromise({
    try: () =>
      separate(song, makeStft(), model.runModel, 4, (done, total) => {
        process.stderr.write(`progress ${done} ${total}\n`)
      }),
    catch: (cause) => new RunnerError({ message: `Separating the stems failed: ${errorMessage(cause)}` })
  })
  yield* model.release
  const features = showFeatures(monoStems(stems))
  const text = encodeAnalysis(analysisOf(features, beats, downbeats, SHOW_RATE, CHROMA_RATE))
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => process.stdout.write(text, (error) => (error ? reject(error) : resolve())))
  )
})

program.pipe(
  Effect.tapCause((cause) => report(errorMessage(Cause.squash(cause)))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
