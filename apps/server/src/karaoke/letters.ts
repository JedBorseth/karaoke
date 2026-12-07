import { Option, Schema } from "effect"

/*
 * What the alignment model hears in the separated vocals: for every 20 ms
 * frame, how likely each of its letters is (log-probabilities), worked out
 * by the runner after separation and kept beside the track as
 * `letters.json`. The lyrics are lined up against it when the song is
 * charted (`align.ts`), so lyrics that turn up later need no model run.
 *
 * The model is wav2vec 2.0 "large" (or, on a box that hasn't exported it,
 * "base") fine-tuned for English speech recognition
 * (`scripts/export-align-model.sh`); `letters.json` records which one heard
 * it, so songs heard by an older one are heard again (`listenRunner.ts`).
 * It reads 16 kHz mono, so the vocals are run through it in 20-second
 * chunks, each with a second of audio either side for context.
 */

/** The model's letters, in the order of its outputs. `-` is CTC's blank, `|` the gap between words. */
export const LABELS = [
  "-",
  "|",
  "E",
  "T",
  "A",
  "O",
  "N",
  "I",
  "H",
  "S",
  "R",
  "D",
  "L",
  "U",
  "M",
  "W",
  "C",
  "F",
  "G",
  "Y",
  "P",
  "B",
  "V",
  "K",
  "'",
  "X",
  "J",
  "Q",
  "Z"
] as const
export const BLANK = 0
export const WORD_GAP = 1

export const ALIGN_SAMPLE_RATE = 16_000
/** Samples per frame: a frame every 20 ms. */
export const ALIGN_HOP = 320
const CHUNK_SAMPLES = 20 * ALIGN_SAMPLE_RATE
const CONTEXT_SAMPLES = ALIGN_SAMPLE_RATE

export const LETTERS_FILE = "letters.json"

export interface Letters {
  readonly frameRate: number
  readonly frames: number
  /** `frames × LABELS.length` log-probabilities, frame by frame. */
  readonly logProbs: Float32Array
}

/** Runs the model on 16 kHz mono audio: `frames × LABELS.length` log-probabilities. */
export type RunAlign = (audio: Float32Array) => Promise<{ readonly logProbs: Float32Array; readonly frames: number }>

/** The letters heard in `audio` (16 kHz mono), chunk by chunk. */
export const lettersOf = async (audio: Float32Array, run: RunAlign): Promise<Letters> => {
  const width = LABELS.length
  const parts: Array<Float32Array> = []
  let frames = 0
  for (let start = 0; start < audio.length; start += CHUNK_SAMPLES) {
    const end = Math.min(audio.length, start + CHUNK_SAMPLES)
    const from = Math.max(0, start - CONTEXT_SAMPLES)
    const to = Math.min(audio.length, end + CONTEXT_SAMPLES)
    // The model needs at least one frame's worth of audio.
    if (to - from < 400) break
    const output = await run(audio.subarray(from, to))
    const skip = Math.floor((start - from) / ALIGN_HOP)
    const take = Math.min(Math.floor((end - start) / ALIGN_HOP), output.frames - skip)
    if (take <= 0) continue
    parts.push(output.logProbs.subarray(skip * width, (skip + take) * width))
    frames += take
  }
  const logProbs = new Float32Array(frames * width)
  let at = 0
  for (const part of parts) {
    logProbs.set(part, at)
    at += part.length
  }
  return { frameRate: ALIGN_SAMPLE_RATE / ALIGN_HOP, frames, logProbs }
}

// ON DISK

/** Steps of a stored log-probability: an eighth of a nat, down to about -32. */
const STEPS_PER_NAT = 8

/** The model that heard letters kept before `letters.json` recorded it. */
export const UNNAMED_ALIGN_MODEL = "wav2vec2-base-960h"

const StoredLetters = Schema.Struct({
  /** The alignment model that heard them (`model.ts`); `UNNAMED_ALIGN_MODEL` when absent. */
  model: Schema.optional(Schema.String),
  frameRate: Schema.Finite,
  labels: Schema.String,
  frames: Schema.Int,
  /** Each log-probability as one byte, `-logProb × 8` capped at 255, base64. */
  data: Schema.String
})
const StoredJson = Schema.fromJsonString(Schema.toCodecJson(StoredLetters))
const decodeStored = Schema.decodeUnknownOption(StoredJson)
const encodeStored = Schema.encodeSync(StoredJson)

/** `letters.json`'s text: a byte a letter a frame, about 360 kB for a four-minute song. */
export const lettersText = (letters: Letters, model: string): string => {
  const bytes = new Uint8Array(letters.logProbs.length)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Math.min(255, Math.max(0, Math.round(-(letters.logProbs[i] ?? 0) * STEPS_PER_NAT)))
  }
  return encodeStored({
    model,
    frameRate: letters.frameRate,
    labels: LABELS.join(""),
    frames: letters.frames,
    data: Buffer.from(bytes).toString("base64")
  })
}

/** The letters back from `letters.json`'s text, when it is whole and for this model's letters. */
export const lettersFrom = (text: string): Option.Option<Letters> =>
  Option.flatMap(decodeStored(text), (stored) => {
    if (stored.labels !== LABELS.join("") || stored.frameRate <= 0) return Option.none()
    const bytes = Buffer.from(stored.data, "base64")
    if (bytes.length !== stored.frames * LABELS.length) return Option.none()
    return Option.some({
      frameRate: stored.frameRate,
      frames: stored.frames,
      logProbs: Float32Array.from(bytes, (step) => -step / STEPS_PER_NAT)
    })
  })

/** The alignment model that heard the letters in `letters.json`'s text; none when it is unreadable. */
export const lettersModelOf = (text: string): Option.Option<string> =>
  Option.map(decodeStored(text), (stored) => stored.model ?? UNNAMED_ALIGN_MODEL)
