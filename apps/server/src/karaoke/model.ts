// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Effect, type FileSystem, Schema } from "effect"

/*
 * The separation model: the vocals specialist of HT-Demucs fine-tuned
 * (Meta's Demucs v4, MIT for both its code and its weights), exported to
 * ONNX by `scripts/export-karaoke-model.sh`, with the STFT left outside it
 * (`stft.ts`). Nobody hosts this export, so it is not downloaded. Its size
 * never changes between exports (its hash can, by a CPU's rounding), so a
 * file of another size is a broken or different export.
 */

export const KARAOKE_MODEL = {
  fileName: "htdemucs-ft-vocals.onnx",
  bytes: 174_264_961
} as const

export class ModelMissing extends Schema.TaggedError<ModelMissing>()("ModelMissing", {
  message: Schema.String
}) {}

/** The model at `path`, when it is there and the right size. */
export const checkModel = (fs: FileSystem.FileSystem, path: string): Effect.Effect<string, ModelMissing> =>
  fs.stat(path).pipe(
    Effect.mapError(
      () =>
        new ModelMissing({
          message: `No vocal separation model at ${path}: export it with scripts/export-karaoke-model.sh`
        })
    ),
    Effect.flatMap((info) =>
      Number(info.size) === KARAOKE_MODEL.bytes
        ? Effect.succeed(path)
        : Effect.fail(
            new ModelMissing({
              message: `The vocal separation model at ${path} is ${info.size} bytes, not ${KARAOKE_MODEL.bytes}: export it again with scripts/export-karaoke-model.sh`
            })
          )
    )
  )
