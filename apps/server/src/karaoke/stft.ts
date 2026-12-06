// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * The spectrogram HT-Demucs reads and the one it writes back, worked out
 * here because ONNX can't hold a complex STFT: the exported model
 * (`scripts/karaoke/export.py`) takes a chunk's spectrogram and returns the
 * vocals' spectrogram, and these turn audio into the first and the second
 * back into audio, exactly as Demucs's own `_spec` and `_ispec` do with
 * `torch.stft` (a periodic Hann window, `normalized=True`, `center=True`
 * with reflected edges).
 *
 * Demucs pads each chunk so that a chunk of `length` samples has exactly
 * `ceil(length / HOP)` frames, lined up with its time branch: by 3/8 of the
 * window on each side (reflected), then by half the window more for the
 * STFT's own centering (reflected again), and drops the first two and last
 * two frames and the top frequency bin.
 */

export const N_FFT = 4096
export const HOP = N_FFT / 4
/** Frequency bins kept: the top one (Nyquist) is dropped. */
export const BINS = N_FFT / 2
const PAD = (HOP / 2) * 3
const SCALE = 1 / Math.sqrt(N_FFT)

/** Frames in a chunk of `length` samples. */
export const framesOf = (length: number): number => Math.ceil(length / HOP)

/** A periodic Hann window, as `torch.hann_window`. */
const WINDOW = (() => {
  const window = new Float64Array(N_FFT)
  for (let n = 0; n < N_FFT; n++) {
    window[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT)
  }
  return window
})()

/** An in-place radix-2 complex FFT of size `N_FFT`, forward or inverse (unscaled). */
const makeFft = () => {
  const bits = Math.log2(N_FFT)
  const reverse = new Uint32Array(N_FFT)
  for (let i = 0; i < N_FFT; i++) {
    let r = 0
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
    reverse[i] = r
  }
  const cos = new Float64Array(N_FFT / 2)
  const sin = new Float64Array(N_FFT / 2)
  for (let k = 0; k < N_FFT / 2; k++) {
    cos[k] = Math.cos((2 * Math.PI * k) / N_FFT)
    sin[k] = Math.sin((2 * Math.PI * k) / N_FFT)
  }
  return (re: Float64Array, im: Float64Array, inverse: boolean): void => {
    for (let i = 0; i < N_FFT; i++) {
      const j = reverse[i] ?? 0
      if (j > i) {
        const r = re[i] ?? 0
        re[i] = re[j] ?? 0
        re[j] = r
        const m = im[i] ?? 0
        im[i] = im[j] ?? 0
        im[j] = m
      }
    }
    const sign = inverse ? 1 : -1
    for (let size = 2; size <= N_FFT; size *= 2) {
      const half = size / 2
      const step = N_FFT / size
      for (let start = 0; start < N_FFT; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step] ?? 0
          const wi = sign * (sin[k * step] ?? 0)
          const a = start + k
          const b = a + half
          const br = re[b] ?? 0
          const bi = im[b] ?? 0
          const tr = br * wr - bi * wi
          const ti = br * wi + bi * wr
          const ar = re[a] ?? 0
          const ai = im[a] ?? 0
          re[b] = ar - tr
          im[b] = ai - ti
          re[a] = ar + tr
          im[a] = ai + ti
        }
      }
    }
  }
}

/** `signal` with `left` and `right` samples mirrored onto its ends, as `F.pad(…, mode='reflect')`. */
export const reflectPad = (signal: Float32Array, left: number, right: number): Float32Array => {
  const length = signal.length
  if (left >= length || right >= length) {
    throw new RangeError("Reflect padding must be shorter than the signal")
  }
  const out = new Float32Array(left + length + right)
  out.set(signal, left)
  for (let i = 1; i <= left; i++) out[left - i] = signal[i] ?? 0
  for (let i = 1; i <= right; i++) {
    out[left + length - 1 + i] = signal[length - 1 - i] ?? 0
  }
  return out
}

export interface Stft {
  /**
   * The spectrogram of each channel of a chunk, in the model's
   * complex-as-channels layout: `[channels × 2, BINS, frames]`, each
   * channel's real part then its imaginary part.
   */
  readonly forward: (channels: ReadonlyArray<Float32Array>) => Float32Array
  /**
   * Audio back from a spectrogram in that same layout, `length` samples a
   * channel: the inverse of `forward`.
   */
  readonly inverse: (spectrogram: Float32Array, channels: number, length: number) => Array<Float32Array>
}

export const makeStft = (): Stft => {
  const fft = makeFft()
  const re = new Float64Array(N_FFT)
  const im = new Float64Array(N_FFT)

  const forward = (channels: ReadonlyArray<Float32Array>): Float32Array => {
    const length = channels[0]?.length ?? 0
    const frames = framesOf(length)
    const out = new Float32Array(channels.length * 2 * BINS * frames)
    channels.forEach((channel, c) => {
      const demucsPadded = reflectPad(channel, PAD, PAD + frames * HOP - length)
      const padded = reflectPad(demucsPadded, N_FFT / 2, N_FFT / 2)
      const realBase = c * 2 * BINS * frames
      const imagBase = realBase + BINS * frames
      for (let t = 0; t < frames; t++) {
        // Frames 0 and 1 are dropped, so this chunk's first is frame 2.
        const start = (t + 2) * HOP
        for (let n = 0; n < N_FFT; n++) {
          re[n] = (padded[start + n] ?? 0) * (WINDOW[n] ?? 0)
          im[n] = 0
        }
        fft(re, im, false)
        for (let f = 0; f < BINS; f++) {
          out[realBase + f * frames + t] = (re[f] ?? 0) * SCALE
          out[imagBase + f * frames + t] = (im[f] ?? 0) * SCALE
        }
      }
    })
    return out
  }

  const inverse = (spectrogram: Float32Array, channelCount: number, length: number): Array<Float32Array> => {
    const frames = framesOf(length)
    // Two empty frames back on each end, as `_ispec` pads them.
    const allFrames = frames + 4
    const outLength = N_FFT + HOP * (allFrames - 1)
    const envelope = new Float64Array(outLength)
    for (let t = 0; t < allFrames; t++) {
      for (let n = 0; n < N_FFT; n++) {
        const w = WINDOW[n] ?? 0
        envelope[t * HOP + n] = (envelope[t * HOP + n] ?? 0) + w * w
      }
    }
    // `torch.istft` trims half a window for centering; `_ispec` then PAD.
    const from = N_FFT / 2 + PAD
    const result: Array<Float32Array> = []
    for (let c = 0; c < channelCount; c++) {
      const sum = new Float64Array(outLength)
      const realBase = c * 2 * BINS * frames
      const imagBase = realBase + BINS * frames
      for (let t = 0; t < frames; t++) {
        for (let f = 0; f < BINS; f++) {
          re[f] = spectrogram[realBase + f * frames + t] ?? 0
          im[f] = spectrogram[imagBase + f * frames + t] ?? 0
        }
        // The dropped Nyquist bin comes back as zero; the rest mirror.
        re[BINS] = 0
        im[BINS] = 0
        for (let f = 1; f < BINS; f++) {
          re[N_FFT - f] = re[f] ?? 0
          im[N_FFT - f] = -(im[f] ?? 0)
        }
        // A real signal: the DC bin's imaginary part is dropped, as irfft does.
        im[0] = 0
        fft(re, im, true)
        const start = (t + 2) * HOP
        // irfft's 1/N, times √N to undo `normalized`.
        const scale = SCALE
        for (let n = 0; n < N_FFT; n++) {
          sum[start + n] = (sum[start + n] ?? 0) + (re[n] ?? 0) * scale * (WINDOW[n] ?? 0)
        }
      }
      const channel = new Float32Array(length)
      for (let i = 0; i < length; i++) {
        const e = envelope[from + i] ?? 0
        channel[i] = e > 1e-11 ? (sum[from + i] ?? 0) / e : 0
      }
      result.push(channel)
    }
    return result
  }

  return { forward, inverse }
}
