import { makeFft } from "./fft.ts"

/*
 * How strongly something new starts in the vocals each frame of the pitch
 * track: the spectral flux of a mel spectrogram, the rise in each band's
 * level over the last two frames (32 ms), summed over the bands. A new
 * syllable shows as a rise in some bands whatever the pitch does (the vowel
 * after a consonant, or another vowel's formants), so it marks the notes a
 * held pitch hides: "on-ly a kiss" sung on one note. The bands are wide
 * enough (a mel scale, 32 bands to 7.6 kHz) that vibrato moving a harmonic
 * within its band shows little.
 *
 * Against hand-made charts this finds a syllable's start inside a held
 * pitch better than a dip in loudness, a dip in the tracker's confidence
 * or a wobble in pitch, and adding those to it finds no more (leave one
 * song out, 8 songs). `segment.ts` cuts notes at its peaks.
 */

const WINDOW = 512
const BANDS = 32
const LOW_HZ = 80
const HIGH_HZ = 7600
/** Frames back a band's level is compared with. */
const LAG = 2
/** A band's floor, as a share of a loud frame's whole power: 40 dB down. */
const FLOOR = 1e-4

const hzToMel = (hz: number) => 2595 * Math.log10(1 + hz / 700)
const melToHz = (mel: number) => 700 * (10 ** (mel / 2595) - 1)

/** Each band's weights over the FFT's bins: triangles, evenly spaced in mels. */
const bandsOf = (sampleRate: number) => {
  const edges = Array.from({ length: BANDS + 2 }, (_, i) =>
    melToHz(hzToMel(LOW_HZ) + ((hzToMel(HIGH_HZ) - hzToMel(LOW_HZ)) * i) / (BANDS + 1))
  )
  const binHz = sampleRate / WINDOW
  return Array.from({ length: BANDS }, (_, b) => {
    const low = edges[b] ?? 0
    const middle = edges[b + 1] ?? 0
    const high = edges[b + 2] ?? 0
    const first = Math.ceil(low / binHz)
    const weights: Array<number> = []
    for (let k = first; k * binHz < high && k < WINDOW / 2; k++) {
      const hz = k * binHz
      weights.push(hz <= middle ? (hz - low) / (middle - low) : (high - hz) / (high - middle))
    }
    return { first, weights }
  })
}

/**
 * The onset strength of `audio` (mono, at `sampleRate`) a frame every `hop`
 * samples: 0 where nothing rises, about 1 at a clear new syllable.
 */
export const onsetStrength = (audio: Float32Array, sampleRate: number, hop: number, frames: number): Float32Array => {
  const fft = makeFft(WINDOW)
  const hann = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW))
  const bands = bandsOf(sampleRate)
  const power = new Float32Array(frames * BANDS)
  const total = new Float32Array(frames)
  const re = new Float64Array(WINDOW)
  const im = new Float64Array(WINDOW)
  for (let t = 0; t < frames; t++) {
    // The window around the frame's middle.
    const from = t * hop + Math.floor(hop / 2) - WINDOW / 2
    for (let i = 0; i < WINDOW; i++) {
      const at = from + i
      re[i] = at >= 0 && at < audio.length ? (audio[at] ?? 0) * (hann[i] ?? 0) : 0
      im[i] = 0
    }
    fft(re, im, false)
    let sum = 0
    bands.forEach(({ first, weights }, b) => {
      let band = 0
      for (let k = 0; k < weights.length; k++) {
        band += (weights[k] ?? 0) * ((re[first + k] ?? 0) ** 2 + (im[first + k] ?? 0) ** 2)
      }
      power[t * BANDS + b] = band
      sum += band
    })
    total[t] = sum
  }
  // Levels against the song's loud frames, so the strength doesn't depend on how loud the vocals came out.
  const sorted = Float32Array.from(total).sort()
  const reference = Math.max(sorted[Math.floor(frames * 0.95)] ?? 0, 1e-12)
  const level = (t: number, b: number) => Math.log((power[t * BANDS + b] ?? 0) / reference + FLOOR)
  const strength = new Float32Array(frames)
  for (let t = LAG; t < frames; t++) {
    let rise = 0
    for (let b = 0; b < BANDS; b++) rise += Math.max(0, level(t, b) - level(t - LAG, b))
    strength[t] = rise / BANDS
  }
  return strength
}
