// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { framesOf, type Stft } from "./stft.ts"

/*
 * A whole song through HT-Demucs, chunk by chunk, as Demucs's own
 * `apply_model` does it (`shifts=0`, `overlap=0.25`): the model only reads
 * 7.8 seconds at a time, so the song goes in chunks that overlap by a
 * quarter, each padded out to a whole chunk with the audio around it, and
 * the chunks' vocals are blended back together with triangular weights,
 * heaviest in each chunk's middle.
 */

export const SAMPLE_RATE = 44_100
/** The model's chunk: 7.8 seconds, the length it was trained on. */
export const CHUNK = Math.floor(7.8 * SAMPLE_RATE)
const OVERLAP = 0.25
export const STRIDE = Math.floor((1 - OVERLAP) * CHUNK)

/** The model's two outputs for one chunk's vocals. */
export interface ModelOutput {
  /** The spectral branch: `[4, BINS, frames]`, as the STFT's layout. */
  readonly spectrogram: Float32Array
  /** The time branch: `[2, CHUNK]`, the left channel then the right. */
  readonly wave: Float32Array
}

/**
 * Runs the model on one chunk: its stereo audio, `[2, CHUNK]`, and its
 * spectrogram, `[4, BINS, frames]`.
 */
export type RunModel = (wave: Float32Array, spectrogram: Float32Array, frames: number) => Promise<ModelOutput>

/** Where each chunk starts. */
export const chunkStarts = (length: number): Array<number> => {
  const starts: Array<number> = []
  for (let start = 0; start < length; start += STRIDE) starts.push(start)
  return starts
}

/** A chunk's blending weight at `i`: a triangle peaking in the middle, at 1. */
export const weightAt = (i: number): number => {
  const half = Math.floor(CHUNK / 2)
  return i < half ? (i + 1) / half : (CHUNK - i) / half
}

/**
 * The vocals of a stereo song, `left` and `right`, the same length as it.
 * `onChunk` hears after each chunk, with how many are done and how many
 * there are.
 */
export const separateVocals = async (
  song: { readonly left: Float32Array; readonly right: Float32Array },
  stft: Stft,
  runModel: RunModel,
  onChunk: (done: number, total: number) => void = () => {}
): Promise<{ left: Float32Array; right: Float32Array }> => {
  const length = song.left.length
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  const weights = new Float32Array(length)
  const starts = chunkStarts(length)
  const frames = framesOf(CHUNK)
  const input = [new Float32Array(CHUNK), new Float32Array(CHUNK)] as const
  const wave = new Float32Array(2 * CHUNK)

  for (const [index, start] of starts.entries()) {
    const chunkLength = Math.min(CHUNK, length - start)
    // Padded to a whole chunk with the audio either side, as `TensorChunk.padded`.
    const lead = Math.floor((CHUNK - chunkLength) / 2)
    const from = start - lead
    for (let i = 0; i < CHUNK; i++) {
      const at = from + i
      const inside = at >= 0 && at < length
      input[0][i] = inside ? (song.left[at] ?? 0) : 0
      input[1][i] = inside ? (song.right[at] ?? 0) : 0
    }
    wave.set(input[0], 0)
    wave.set(input[1], CHUNK)
    const output = await runModel(wave, stft.forward(input), frames)
    const [spectralLeft, spectralRight] = stft.inverse(output.spectrogram, 2, CHUNK)
    for (let i = 0; i < chunkLength; i++) {
      const at = lead + i
      const weight = weightAt(i)
      left[start + i] = (left[start + i] ?? 0) + weight * ((spectralLeft?.[at] ?? 0) + (output.wave[at] ?? 0))
      right[start + i] =
        (right[start + i] ?? 0) + weight * ((spectralRight?.[at] ?? 0) + (output.wave[CHUNK + at] ?? 0))
      weights[start + i] = (weights[start + i] ?? 0) + weight
    }
    onChunk(index + 1, starts.length)
  }
  for (let i = 0; i < length; i++) {
    const weight = weights[i] ?? 1
    left[i] = (left[i] ?? 0) / weight
    right[i] = (right[i] ?? 0) / weight
  }
  return { left, right }
}
