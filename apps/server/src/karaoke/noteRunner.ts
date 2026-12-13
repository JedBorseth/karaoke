import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Option, Schema } from "effect"
import { lettersFrom } from "./letters.ts"
import { heardNotesText, noteSourceOf } from "./noteModel.ts"
import { hearNotes } from "./noteOnnx.ts"
import { errorMessage, RunnerError, report } from "./onnx.ts"
import { NoteRunnerArgsJson } from "./runnerArgs.ts"
import { pitchTrackOf } from "./track.ts"

/*
 * Hears a made track's notes with the note model (`noteModel.ts`): reads
 * its pitch track and its letters, never its audio, and writes what the
 * model answers as `notes.json`, for the chart to read its notes off. In a
 * process of its own, as the other runners, so the server never loads
 * onnxruntime-node. About a second a song on the CPU.
 *
 *   node noteRunner.ts '<NoteRunnerArgs as JSON>'
 *
 * The file is written aside and renamed over the old one, so a reader never
 * sees half of it.
 */

const program = Effect.gen(function* () {
  const args = yield* Schema.decodeUnknownEffect(NoteRunnerArgsJson)(process.argv[2] ?? "").pipe(
    Effect.mapError(() => new RunnerError({ message: "Usage: node noteRunner.ts '<NoteRunnerArgs JSON>'" }))
  )
  const fs = yield* FileSystem.FileSystem
  const track = Option.getOrUndefined(pitchTrackOf(yield* fs.readFileString(args.pitch)))
  if (track === undefined) return yield* new RunnerError({ message: `${args.pitch} is not a pitch track` })
  // Without letters the model hears a blank in every frame: worse notes, but notes.
  const letters =
    args.letters === undefined
      ? null
      : Option.getOrNull(
          Option.flatMap(yield* Effect.option(fs.readFileString(args.letters)), (text) => lettersFrom(text))
        )
  const heard = yield* hearNotes(args.model, track, letters, args.threads)
  const aside = `${args.out}.${process.pid}.tmp`
  yield* fs.writeFileString(aside, heardNotesText(heard, noteSourceOf(track, letters)))
  yield* fs.rename(aside, args.out)
})

program.pipe(
  Effect.tapCause((cause) => report(errorMessage(Cause.squash(cause)))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
