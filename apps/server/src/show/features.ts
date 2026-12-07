import { hannWindow, makeFft } from "../karaoke/fft.ts"

/*
 * What the TV's show is cued from, read off a song's four stems (HT-Demucs:
 * drums, bass, other, vocals, each mono at 44.1 kHz):
 *
 * - envelopes, `SHOW_RATE` frames a second, each 0 to 1 for this song
 *   (its loud parts near 1): the whole mix, each stem, the drums' kick
 *   (40–130 Hz), snare (1.5–5 kHz) and hats (7–16 kHz), and the mix's
 *   brightness (its spectral centroid, 300 Hz to 6 kHz on a log scale);
 * - the drums' hits, each band's onsets: where its energy jumps well
 *   above what came just before;
 * - chroma, `CHROMA_RATE` frames a second: how strongly each of the 12
 *   pitch classes (C first) sounds in the harmony (bass and other, no
 *   drums), the strongest 1.
 *
 * Pure, so it is tested on made-up stems.
 */

export const STEM_SAMPLE_RATE = 44_100
export const SHOW_RATE = 50
export const CHROMA_RATE = 10
const HOP = STEM_SAMPLE_RATE / SHOW_RATE
const BAND_FFT = 2048
const CHROMA_FFT = 8192
const CHROMA_HOP = STEM_SAMPLE_RATE / CHROMA_RATE

export const ENVELOPES = ["mix", "drums", "kick", "snare", "hat", "bass", "other", "vocals", "brightness"] as const
export type EnvelopeName = (typeof ENVELOPES)[number]

export type HitKind = "Kick" | "Snare" | "Hat"

export interface Hit {
  readonly at: number
  readonly kind: HitKind
  /** 0 to 1: how hard, against this song's hardest hits of the kind. */
  readonly strength: number
}

export interface Stems {
  readonly drums: Float32Array
  readonly bass: Float32Array
  readonly other: Float32Array
  readonly vocals: Float32Array
}

export interface ShowFeatures {
  readonly duration: number
  readonly envelopes: Readonly<Record<EnvelopeName, Uint8Array>>
  readonly chroma: Uint8Array
  readonly hits: ReadonlyArray<Hit>
}

/** The `fraction` quantile of `values` (0 for none). */
export const quantile = (values: ArrayLike<number>, fraction: number): number => {
  if (values.length === 0) return 0
  const sorted = Float64Array.from(values).sort()
  const at = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))))
  return sorted[at] ?? 0
}

/** Each frame's RMS over two hops around it. */
export const rmsEnvelope = (signal: Float32Array, frames: number): Float32Array => {
  const out = new Float32Array(frames)
  for (let t = 0; t < frames; t++) {
    const from = Math.max(0, Math.round((t - 1) * HOP))
    const to = Math.min(signal.length, Math.round((t + 1) * HOP))
    let sum = 0
    for (let i = from; i < to; i++) {
      const x = signal[i] ?? 0
      sum += x * x
    }
    out[t] = to > from ? Math.sqrt(sum / (to - from)) : 0
  }
  return out
}

/** `values` as bytes, 255 at `reference` (and above). */
export const toBytes = (values: ArrayLike<number>, reference: number): Uint8Array => {
  const out = new Uint8Array(values.length)
  if (!(reference > 0)) return out
  for (let i = 0; i < values.length; i++) {
    out[i] = Math.round(Math.min(1, Math.max(0, (values[i] ?? 0) / reference)) * 255)
  }
  return out
}

interface Spectra {
  /** `[frames, bins]` magnitudes. */
  readonly data: Float32Array
  readonly bins: number
  readonly frames: number
}

/** Magnitude spectra of `size`-point Hann windows centered every `hop` samples (zeros past the ends). */
const spectra = (signal: Float32Array, size: number, hop: number, frames: number): Spectra => {
  const bins = size / 2 + 1
  const fft = makeFft(size)
  const window = hannWindow(size)
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  const data = new Float32Array(frames * bins)
  for (let t = 0; t < frames; t++) {
    const from = Math.round(t * hop) - size / 2
    for (let n = 0; n < size; n++) {
      re[n] = (signal[from + n] ?? 0) * (window[n] ?? 0)
      im[n] = 0
    }
    fft(re, im, false)
    for (let f = 0; f < bins; f++) data[t * bins + f] = Math.hypot(re[f] ?? 0, im[f] ?? 0)
  }
  return { data, bins, frames }
}

const binOf = (hz: number, size: number) => Math.round((hz * size) / STEM_SAMPLE_RATE)

/** Each frame's energy (RMS of the magnitudes) between `low` and `high` Hz. */
const bandEnergy = (spec: Spectra, size: number, low: number, high: number): Float32Array => {
  const from = Math.max(1, binOf(low, size))
  const to = Math.min(spec.bins - 1, binOf(high, size))
  const out = new Float32Array(spec.frames)
  for (let t = 0; t < spec.frames; t++) {
    let sum = 0
    for (let f = from; f <= to; f++) {
      const m = spec.data[t * spec.bins + f] ?? 0
      sum += m * m
    }
    out[t] = Math.sqrt(sum / Math.max(1, to - from + 1))
  }
  return out
}

/** Each frame's spectral centroid as 0 (300 Hz or lower) to 1 (6 kHz or higher), on a log scale. */
const brightnessOf = (spec: Spectra, size: number): Float32Array => {
  const out = new Float32Array(spec.frames)
  const low = Math.log(300)
  const high = Math.log(6000)
  for (let t = 0; t < spec.frames; t++) {
    let weighted = 0
    let total = 0
    for (let f = 1; f < spec.bins; f++) {
      const m = spec.data[t * spec.bins + f] ?? 0
      weighted += m * ((f * STEM_SAMPLE_RATE) / size)
      total += m
    }
    const centroid = total > 1e-9 ? weighted / total : 300
    out[t] = Math.min(1, Math.max(0, (Math.log(Math.max(1, centroid)) - low) / (high - low)))
  }
  return out
}

/** The minimum gap between two hits of a kind, in frames. */
const MIN_GAP: Readonly<Record<HitKind, number>> = { Kick: 5, Snare: 5, Hat: 3 }

/**
 * The onsets in one band's energy: frames where its log energy rises the
 * most within ±2 frames, well above the rises around it, and the band is
 * sounding. `present` scales the strengths (a song without drums has no
 * hard hits).
 */
export const onsetsOf = (energy: Float32Array, kind: HitKind, present: number): Array<Hit> => {
  const reference = quantile(energy, 0.98)
  if (!(reference > 1e-6) || present <= 0) return []
  const level = new Float32Array(energy.length)
  for (let t = 0; t < energy.length; t++) level[t] = Math.log1p((20 * (energy[t] ?? 0)) / reference)
  const flux = new Float32Array(energy.length)
  for (let t = 1; t < energy.length; t++) flux[t] = Math.max(0, (level[t] ?? 0) - (level[t - 1] ?? 0))
  const delta = 0.1 * quantile(flux, 0.99)
  const candidates: Array<{ frame: number; flux: number }> = []
  for (let t = 1; t < flux.length; t++) {
    const value = flux[t] ?? 0
    if (value <= delta) continue
    let isPeak = true
    for (let k = Math.max(0, t - 2); k <= Math.min(flux.length - 1, t + 2); k++) {
      if ((flux[k] ?? 0) > value) isPeak = false
    }
    if (!isPeak) continue
    let sum = 0
    let count = 0
    for (let k = Math.max(0, t - 10); k <= Math.min(flux.length - 1, t + 2); k++) {
      sum += flux[k] ?? 0
      count++
    }
    if (value < 1.4 * (sum / count) + delta) continue
    // The band must actually sound once the hit lands.
    if (((energy[Math.min(energy.length - 1, t + 1)] ?? 0) as number) < 0.12 * reference) continue
    const last = candidates.at(-1)
    if (last !== undefined && t - last.frame < MIN_GAP[kind]) {
      if (value > last.flux) candidates[candidates.length - 1] = { frame: t, flux: value }
      continue
    }
    candidates.push({ frame: t, flux: value })
  }
  const loud = quantile(
    candidates.map((c) => c.flux),
    0.9
  )
  return candidates.map(({ frame, flux: value }) => ({
    // The rise happened between this frame and the last.
    at: Math.max(0, (frame - 0.5) / SHOW_RATE),
    kind,
    strength: Math.min(1, (value / (loud > 0 ? loud : value)) * present)
  }))
}

/** 12 pitch-class strengths a frame, from the harmony's spectra (55 Hz to 5 kHz). */
const chromaOf = (spec: Spectra, size: number): Uint8Array => {
  const out = new Uint8Array(spec.frames * 12)
  const pitchClass = new Int8Array(spec.bins).fill(-1)
  for (let f = binOf(55, size); f <= Math.min(spec.bins - 1, binOf(5000, size)); f++) {
    const hz = (f * STEM_SAMPLE_RATE) / size
    const midi = 69 + 12 * Math.log2(hz / 440)
    pitchClass[f] = ((Math.round(midi) % 12) + 12) % 12
  }
  const sums = new Float64Array(12)
  for (let t = 0; t < spec.frames; t++) {
    sums.fill(0)
    for (let f = 0; f < spec.bins; f++) {
      const pc = pitchClass[f] ?? -1
      if (pc < 0) continue
      const m = spec.data[t * spec.bins + f] ?? 0
      sums[pc] = (sums[pc] ?? 0) + m * m
    }
    let max = 0
    for (const s of sums) max = Math.max(max, s)
    for (let pc = 0; pc < 12; pc++) {
      out[t * 12 + pc] = max > 1e-9 ? Math.round(Math.sqrt((sums[pc] ?? 0) / max) * 255) : 0
    }
  }
  return out
}

const sum = (a: Float32Array, b: Float32Array): Float32Array => {
  const out = new Float32Array(a.length)
  for (let i = 0; i < a.length; i++) out[i] = (a[i] ?? 0) + (b[i] ?? 0)
  return out
}

/** Everything the show is cued from, out of a song's stems. */
export const showFeatures = (stems: Stems): ShowFeatures => {
  const length = stems.drums.length
  const frames = Math.max(1, Math.ceil(length / HOP))
  const harmony = sum(stems.bass, stems.other)
  const mix = sum(sum(harmony, stems.drums), stems.vocals)

  const rms = {
    mix: rmsEnvelope(mix, frames),
    drums: rmsEnvelope(stems.drums, frames),
    bass: rmsEnvelope(stems.bass, frames),
    other: rmsEnvelope(stems.other, frames),
    vocals: rmsEnvelope(stems.vocals, frames)
  }
  const loudMix = quantile(rms.mix, 0.98)
  /** How much a stem is in the song: 1 once its loud parts reach a fifth of the mix's. */
  const presence = (envelope: Float32Array) =>
    loudMix > 1e-6 ? Math.min(1, quantile(envelope, 0.98) / (0.2 * loudMix)) : 0
  /** A stem's envelope: 1 at its own loud parts, scaled down when it is barely there. */
  const stemBytes = (envelope: Float32Array) =>
    toBytes(envelope, quantile(envelope, 0.98) / Math.max(1e-6, presence(envelope)))

  const drumSpectra = spectra(stems.drums, BAND_FFT, HOP, frames)
  const kick = bandEnergy(drumSpectra, BAND_FFT, 40, 130)
  const snare = bandEnergy(drumSpectra, BAND_FFT, 1500, 5000)
  const hat = bandEnergy(drumSpectra, BAND_FFT, 7000, 16_000)
  const drumsPresent = presence(rms.drums)
  const bandBytes = (energy: Float32Array) => toBytes(energy, quantile(energy, 0.98) / Math.max(1e-6, drumsPresent))

  const brightness = brightnessOf(spectra(mix, BAND_FFT, HOP, frames), BAND_FFT)
  const chromaFrames = Math.max(1, Math.ceil(length / CHROMA_HOP))
  const chroma = chromaOf(spectra(harmony, CHROMA_FFT, CHROMA_HOP, chromaFrames), CHROMA_FFT)

  const hits = [
    ...onsetsOf(kick, "Kick", drumsPresent),
    ...onsetsOf(snare, "Snare", drumsPresent),
    ...onsetsOf(hat, "Hat", drumsPresent)
  ].sort((a, b) => a.at - b.at)

  return {
    duration: length / STEM_SAMPLE_RATE,
    envelopes: {
      mix: toBytes(rms.mix, loudMix),
      drums: stemBytes(rms.drums),
      kick: bandBytes(kick),
      snare: bandBytes(snare),
      hat: bandBytes(hat),
      bass: stemBytes(rms.bass),
      other: stemBytes(rms.other),
      vocals: stemBytes(rms.vocals),
      brightness: toBytes(brightness, 1)
    },
    chroma,
    hits
  }
}
