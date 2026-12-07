import { hannWindow, makeFft } from "../karaoke/fft.ts"
import { reflectPad } from "../karaoke/stft.ts"

/*
 * A song's beats and downbeats, by Beat This! (CPJKU, MIT; exported by
 * `scripts/karaoke/export_beats.py`), as its own inference finds them:
 *
 * - the song as 22.05 kHz mono, each 441-sample hop (50 frames a second)
 *   a magnitude spectrum (1024-point periodic Hann window, centered with
 *   reflected edges, scaled by 1/√1024). The model's graph does the mel
 *   bands and the log itself.
 * - 1500 frames (30 s) a chunk, chunks overlapping by 6 frames, whose
 *   edges are dropped; earlier chunks win where they overlap.
 * - its "minimal" postprocessing: each frame whose logit is the highest
 *   within ±3 frames and above 0 (over even odds) is a beat, neighbouring
 *   frames are merged, and each downbeat moves to its nearest beat.
 */

export const BEAT_SAMPLE_RATE = 22_050
export const BEAT_FFT = 1024
export const BEAT_HOP = 441
export const BEAT_FPS = BEAT_SAMPLE_RATE / BEAT_HOP
export const BEAT_BINS = BEAT_FFT / 2 + 1
/** The frames the model reads at a time. */
export const BEAT_CHUNK = 1500
/** Frames at each chunk's edges the model wasn't trained to answer. */
export const BEAT_BORDER = 6

const WINDOW = hannWindow(BEAT_FFT)
const SCALE = 1 / Math.sqrt(BEAT_FFT)

/** Frames in `length` samples, as `torch.stft` with `center=True`. */
export const beatFramesOf = (length: number): number => Math.floor(length / BEAT_HOP) + 1

/** Each frame's magnitude spectrum, `[frames, BEAT_BINS]`. */
export const magnitudes = (signal: Float32Array): { readonly data: Float32Array; readonly frames: number } => {
  const frames = beatFramesOf(signal.length)
  const half = BEAT_FFT / 2
  // Reflecting needs more samples than the pad; a sliver of a song is padded with silence first.
  const source = signal.length > half ? signal : Float32Array.from({ length: half + 1 }, (_, i) => signal[i] ?? 0)
  const padded = reflectPad(source, half, half)
  const data = new Float32Array(frames * BEAT_BINS)
  const fft = makeFft(BEAT_FFT)
  const re = new Float64Array(BEAT_FFT)
  const im = new Float64Array(BEAT_FFT)
  for (let t = 0; t < frames; t++) {
    const start = t * BEAT_HOP
    for (let n = 0; n < BEAT_FFT; n++) {
      re[n] = (padded[start + n] ?? 0) * (WINDOW[n] ?? 0)
      im[n] = 0
    }
    fft(re, im, false)
    for (let f = 0; f < BEAT_BINS; f++) {
      data[t * BEAT_BINS + f] = Math.hypot(re[f] ?? 0, im[f] ?? 0) * SCALE
    }
  }
  return { data, frames }
}

/** Where each chunk starts (the first before 0), as Beat This!'s `split_piece`. */
export const chunkStarts = (frames: number): Array<number> => {
  const starts: Array<number> = []
  for (let start = -BEAT_BORDER; start < frames - BEAT_BORDER; start += BEAT_CHUNK - 2 * BEAT_BORDER) {
    starts.push(start)
  }
  if (frames > BEAT_CHUNK - 2 * BEAT_BORDER && starts.length > 0) {
    starts[starts.length - 1] = frames - (BEAT_CHUNK - BEAT_BORDER)
  }
  return starts
}

/** The model's beat and downbeat logits for one chunk of `BEAT_CHUNK` frames. */
export type RunBeats = (
  magnitude: Float32Array
) => Promise<{ readonly beat: Float32Array; readonly downbeat: Float32Array }>

/** Every frame's beat and downbeat logits, chunk by chunk. */
export const beatLogits = async (
  spectrum: { readonly data: Float32Array; readonly frames: number },
  run: RunBeats
): Promise<{ beat: Float32Array; downbeat: Float32Array }> => {
  const { data, frames } = spectrum
  const beat = new Float32Array(frames).fill(-1000)
  const downbeat = new Float32Array(frames).fill(-1000)
  const starts = chunkStarts(frames)
  const chunk = new Float32Array(BEAT_CHUNK * BEAT_BINS)
  // Last first, so the earlier chunks win where they overlap ("keep_first").
  for (const start of [...starts].reverse()) {
    chunk.fill(0)
    for (let t = 0; t < BEAT_CHUNK; t++) {
      const frame = start + t
      if (frame < 0 || frame >= frames) continue
      chunk.set(data.subarray(frame * BEAT_BINS, (frame + 1) * BEAT_BINS), t * BEAT_BINS)
    }
    const out = await run(chunk)
    for (let t = BEAT_BORDER; t < BEAT_CHUNK - BEAT_BORDER; t++) {
      const frame = start + t
      if (frame < 0 || frame >= frames) continue
      beat[frame] = out.beat[t] ?? -1000
      downbeat[frame] = out.downbeat[t] ?? -1000
    }
  }
  return { beat, downbeat }
}

/** Frames whose logit is above 0 and the highest within ±3 frames, neighbours merged (`deduplicate_peaks`). */
export const peakFrames = (logits: Float32Array): Array<number> => {
  const peaks: Array<number> = []
  for (let t = 0; t < logits.length; t++) {
    const value = logits[t] ?? -1000
    if (!(value > 0)) continue
    let isMax = true
    for (let k = Math.max(0, t - 3); k <= Math.min(logits.length - 1, t + 3); k++) {
      if ((logits[k] ?? -1000) > value) {
        isMax = false
        break
      }
    }
    if (isMax) peaks.push(t)
  }
  const merged: Array<number> = []
  let current: number | undefined
  let count = 0
  for (const peak of peaks) {
    if (current !== undefined && peak - current <= 1) {
      count += 1
      current += (peak - current) / count
    } else {
      if (current !== undefined) merged.push(current)
      current = peak
      count = 1
    }
  }
  if (current !== undefined) merged.push(current)
  return merged
}

/** Beats and downbeats in seconds from the logits, each downbeat on its nearest beat. */
export const beatsFrom = (logits: {
  readonly beat: Float32Array
  readonly downbeat: Float32Array
}): { beats: Array<number>; downbeats: Array<number> } => {
  const beats = peakFrames(logits.beat).map((frame) => frame / BEAT_FPS)
  const snapped = peakFrames(logits.downbeat).map((frame) => {
    const time = frame / BEAT_FPS
    let best = time
    let bestDistance = Number.POSITIVE_INFINITY
    for (const beat of beats) {
      const distance = Math.abs(beat - time)
      if (distance < bestDistance) {
        best = beat
        bestDistance = distance
      }
    }
    return best
  })
  const downbeats = [...new Set(snapped)].sort((a, b) => a - b)
  return { beats, downbeats }
}

/** A song's beats and downbeats in seconds, from its 22.05 kHz mono samples. */
export const findBeats = async (
  signal: Float32Array,
  run: RunBeats
): Promise<{ beats: Array<number>; downbeats: Array<number> }> => beatsFrom(await beatLogits(magnitudes(signal), run))
