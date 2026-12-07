import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Schema } from "effect"
import { decodeStereo } from "./ffmpeg.ts"
import { type ALIGN_SAMPLE_RATE, lettersText } from "./letters.ts"
import { errorMessage, hearLetters, RunnerError, report, swiftF0Of } from "./onnx.ts"
import { ListenRunnerArgsJson } from "./runnerArgs.ts"
import { SWIFT_F0_SAMPLE_RATE } from "./swiftF0.ts"
import { pitchTrackText } from "./track.ts"

/*
 * Hears a made track's kept vocals again, without separating the song
 * again: with the pitch model (SwiftF0) for a `pitch.json` YIN tracked, and
 * with the alignment model for `letters.json` an older alignment model
 * heard. In a process of its own, as the other runners, so the server never
 * loads onnxruntime-node. The pitch takes a few seconds a song, the letters
 * about a minute on the CPU.
 *
 *   node listenRunner.ts '<ListenRunnerArgs as JSON>'
 *
 * ffmpeg decodes the vocals at 16 kHz once, for both models; each file is
 * written aside and renamed over its old one, so a reader never sees half
 * of it.
 */

const program = Effect.gen(function* () {
  const args = yield* Schema.decodeUnknownEffect(ListenRunnerArgsJson)(process.argv[2] ?? "").pipe(
    Effect.mapError(() => new RunnerError({ message: "Usage: node listenRunner.ts '<ListenRunnerArgs JSON>'" }))
  )
  const fs = yield* FileSystem.FileSystem
  const keep = (out: string, text: string) =>
    Effect.gen(function* () {
      const aside = `${out}.${process.pid}.tmp`
      yield* fs.writeFileString(aside, text)
      yield* fs.rename(aside, out)
    })
  // Both models read 16 kHz mono.
  const rate: typeof SWIFT_F0_SAMPLE_RATE & typeof ALIGN_SAMPLE_RATE = SWIFT_F0_SAMPLE_RATE
  const { left, right } = yield* decodeStereo(args.ffmpeg, args.vocals, args.maxSeconds, rate)
  const mono = new Float32Array(left.length)
  for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * ((left[i] ?? 0) + (right[i] ?? 0))
  if (args.pitch !== undefined) {
    yield* keep(args.pitch.out, pitchTrackText(yield* swiftF0Of(args.pitch.model, mono, args.threads)))
  }
  if (args.letters !== undefined) {
    const letters = yield* hearLetters(args.letters.model, mono, args.device, args.threads)
    yield* keep(args.letters.out, lettersText(letters, args.letters.name))
  }
})

program.pipe(
  Effect.tapCause((cause) => report(errorMessage(Cause.squash(cause)))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
