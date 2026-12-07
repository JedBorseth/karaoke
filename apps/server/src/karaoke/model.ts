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

/**
 * The lyrics alignment model: wav2vec 2.0 "base" fine-tuned for English
 * speech recognition (Meta's fairseq weights, MIT), exported to ONNX by
 * `scripts/export-align-model.sh`. Optional: without it, lyrics are timed
 * from LRCLIB and the vocals' notes alone.
 */
export const ALIGN_MODEL = {
  fileName: "wav2vec2-base-960h-letters.onnx",
  bytes: 377_826_537
} as const

export class ModelMissing extends Schema.TaggedError<ModelMissing>()("ModelMissing", {
  message: Schema.String
}) {}

interface ModelSpec {
  readonly name: string
  readonly bytes: number
  readonly script: string
}

const SEPARATION: ModelSpec = {
  name: "vocal separation model",
  bytes: KARAOKE_MODEL.bytes,
  script: "scripts/export-karaoke-model.sh"
}
const ALIGNMENT: ModelSpec = {
  name: "lyrics alignment model",
  bytes: ALIGN_MODEL.bytes,
  script: "scripts/export-align-model.sh"
}

const checkFile = (fs: FileSystem.FileSystem, path: string, spec: ModelSpec): Effect.Effect<string, ModelMissing> =>
  fs.stat(path).pipe(
    Effect.mapError(() => new ModelMissing({ message: `No ${spec.name} at ${path}: export it with ${spec.script}` })),
    Effect.flatMap((info) =>
      Number(info.size) === spec.bytes
        ? Effect.succeed(path)
        : Effect.fail(
            new ModelMissing({
              message: `The ${spec.name} at ${path} is ${info.size} bytes, not ${spec.bytes}: export it again with ${spec.script}`
            })
          )
    )
  )

/** The separation model at `path`, when it is there and the right size. */
export const checkModel = (fs: FileSystem.FileSystem, path: string): Effect.Effect<string, ModelMissing> =>
  checkFile(fs, path, SEPARATION)

/** The alignment model at `path`, when it is there and the right size. */
export const checkAlignModel = (fs: FileSystem.FileSystem, path: string): Effect.Effect<string, ModelMissing> =>
  checkFile(fs, path, ALIGNMENT)
