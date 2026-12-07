// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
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
 * The lyrics alignment model: wav2vec 2.0 "large" fine-tuned for English
 * speech recognition (Meta's fairseq weights, MIT), exported to ONNX by
 * `scripts/export-align-model.sh`. Optional: without it, lyrics are timed
 * from LRCLIB and the vocals' notes alone.
 */
export const ALIGN_MODEL = {
  name: "wav2vec2-large-960h",
  fileName: "wav2vec2-large-960h-letters.onnx",
  bytes: 1_262_314_070
} as const

/**
 * The "base" model the export script made before "large": a box that has
 * only it keeps aligning with it (a little less closely) until "large" is
 * exported.
 */
export const BASE_ALIGN_MODEL = {
  name: "wav2vec2-base-960h",
  fileName: "wav2vec2-base-960h-letters.onnx",
  bytes: 377_826_537
} as const

const ALIGN_MODELS = [ALIGN_MODEL, BASE_ALIGN_MODEL] as const

/** An alignment model on disk, and which one it is (`letters.json` records it). */
export interface AlignModel {
  readonly path: string
  readonly name: string
}

/**
 * The show's models (`scripts/export-show-models.sh`), both optional:
 * without them songs have no show, and the TV's visuals follow the sound
 * as it plays. HT-Demucs (Meta's Demucs v4, MIT) with all four of its
 * sources, for each stem's energy and the drums' hits, and Beat This!
 * (CPJKU, MIT), for the beats and downbeats.
 */
export const STEMS_MODEL = {
  fileName: "htdemucs-stems.onnx",
  bytes: 174_265_098
} as const

export const BEATS_MODEL = {
  fileName: "beat-this-final0.onnx",
  bytes: 85_176_867
} as const

/**
 * The pitch model: SwiftF0 (lars76/swift-f0, MIT), for the vocals' melody
 * (`swiftF0.ts`). Small enough to fetch: the server downloads it into the
 * models folder the first time it is needed, from the commit it was tested
 * at, and checks its hash. Optional: without it, the runner tracks the
 * pitch with YIN.
 */
export const PITCH_MODEL = {
  fileName: "swift-f0.onnx",
  bytes: 135_090,
  sha256: "6385e8c2ebc3872e82c9ff5946228de44cd3be77a750ea53698b7dbfe94b0a22",
  url: "https://raw.githubusercontent.com/lars76/swift-f0/d1ba77fe5331310b778ebe126b6cb3656d41d24f/swift_f0/model.onnx"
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

const STEMS: ModelSpec = {
  name: "show's stems model",
  bytes: STEMS_MODEL.bytes,
  script: "scripts/export-show-models.sh"
}
const BEATS: ModelSpec = {
  name: "show's beat model",
  bytes: BEATS_MODEL.bytes,
  script: "scripts/export-show-models.sh"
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

const exportAlign = "export it with scripts/export-align-model.sh"

/** The alignment model at `path`, when it is there and the size of one of the alignment models. */
export const checkAlignModel = (fs: FileSystem.FileSystem, path: string): Effect.Effect<AlignModel, ModelMissing> =>
  fs.stat(path).pipe(
    Effect.mapError(() => new ModelMissing({ message: `No lyrics alignment model at ${path}: ${exportAlign}` })),
    Effect.flatMap((info) => {
      const spec = ALIGN_MODELS.find((model) => model.bytes === Number(info.size))
      return spec === undefined
        ? Effect.fail(
            new ModelMissing({
              message: `The lyrics alignment model at ${path} is ${info.size} bytes, not ${ALIGN_MODEL.bytes}: ${exportAlign} again`
            })
          )
        : Effect.succeed({ path, name: spec.name })
    })
  )

/**
 * The alignment model in the models folder: "large" when it is there, else
 * "base" (exported before "large").
 */
export const findAlignModel = (fs: FileSystem.FileSystem, modelsDir: string): Effect.Effect<AlignModel, ModelMissing> =>
  checkAlignModel(fs, join(modelsDir, ALIGN_MODEL.fileName)).pipe(
    Effect.catch((large) =>
      checkAlignModel(fs, join(modelsDir, BASE_ALIGN_MODEL.fileName)).pipe(Effect.mapError(() => large))
    )
  )

/** The show's two models at these paths, when both are there and the right size. */
export const checkShowModels = (
  fs: FileSystem.FileSystem,
  paths: { readonly stems: string; readonly beats: string }
): Effect.Effect<{ readonly stems: string; readonly beats: string }, ModelMissing> =>
  Effect.all({ stems: checkFile(fs, paths.stems, STEMS), beats: checkFile(fs, paths.beats, BEATS) })

const PITCH: ModelSpec = {
  name: "pitch model",
  bytes: PITCH_MODEL.bytes,
  script: `the server, which downloads it from ${PITCH_MODEL.url}`
}

/**
 * The pitch model at `path`: there already, or downloaded there now (whole,
 * and only when its hash is `sha256`). `download` answers the model's bytes.
 */
export const ensurePitchModel = (
  fs: FileSystem.FileSystem,
  path: string,
  download: (url: string) => Promise<Uint8Array> = async (url) => {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
  },
  sha256: string = PITCH_MODEL.sha256
): Effect.Effect<string, ModelMissing> =>
  checkFile(fs, path, PITCH).pipe(
    Effect.catch(() =>
      Effect.gen(function* () {
        const bytes = yield* Effect.tryPromise({
          try: () => download(PITCH_MODEL.url),
          catch: (cause) =>
            new ModelMissing({
              message: `Downloading the pitch model failed: ${cause instanceof Error ? cause.message : String(cause)}`
            })
        })
        const hash = createHash("sha256").update(bytes).digest("hex")
        if (hash !== sha256) {
          return yield* new ModelMissing({
            message: `The pitch model downloaded is not the one tested (sha256 ${hash})`
          })
        }
        const aside = `${path}.${process.pid}.download`
        yield* Effect.gen(function* () {
          yield* fs.makeDirectory(dirname(path), { recursive: true })
          yield* fs.writeFile(aside, bytes)
          yield* fs.rename(aside, path)
        }).pipe(
          Effect.mapError((error) => new ModelMissing({ message: `Keeping the pitch model failed: ${error.message}` }))
        )
        return path
      })
    )
  )
