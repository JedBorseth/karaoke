import { Effect } from "effect"
import type { Letters } from "./letters.ts"
import { type HeardNotes, heardNotesOf, NOTE_FEATURES, noteFeatures } from "./noteModel.ts"
import { errorMessage, openSession, RunnerError } from "./onnx.ts"
import type { PitchTrack } from "./track.ts"

/*
 * The note model (`noteModel.ts`) in ONNX Runtime: for the note runner
 * (`noteRunner.ts`) and the scoring scripts, never the server. It is small
 * (half a megabyte, a second or two a song on the CPU), so it is kept in
 * the repository and never sent to a GPU.
 */

/** What the note model hears in a song's pitch track and letters. */
export const hearNotes = (modelPath: string, track: PitchTrack, letters: Letters | null, threads: number) =>
  Effect.gen(function* () {
    const session = yield* openSession(modelPath, "note model", { _tag: "Cpu" }, threads)
    const ort = yield* Effect.promise(() => import("onnxruntime-node"))
    const frames = track.midi.length
    if (frames === 0) return heardNotesOf(new Float32Array(0), track.frameRate)
    const features = noteFeatures(track, letters)
    return yield* Effect.tryPromise({
      try: async (): Promise<HeardNotes> => {
        const outputs = await session.run({
          features: new ort.Tensor("float32", features, [1, frames, NOTE_FEATURES])
        })
        const heard = outputs.heard?.data
        if (!(heard instanceof Float32Array) || heard.length !== frames * 3) {
          throw new Error("The note model answered nothing")
        }
        return heardNotesOf(heard, track.frameRate)
      },
      catch: (cause) => new RunnerError({ message: `Hearing the notes failed: ${errorMessage(cause)}` })
    })
  }).pipe(Effect.scoped)
