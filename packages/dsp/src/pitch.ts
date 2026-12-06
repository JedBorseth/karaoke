// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * The pitch of a voice, by YIN (de Cheveigné and Kawahara, 2002): how much
 * a stretch of the signal differs from itself shifted by each period, with
 * the difference normalized so the first dip under a threshold is the true
 * period rather than a multiple of it. Used twice, so that the singer is
 * judged by the same ear that charted the song: the server charts the
 * separated vocals, and the browser follows the singer's mic (`listen.ts`).
 *
 * A voice sits between about 70 Hz (a low bass) and 1100 Hz (a high
 * soprano's top), so only those periods are tried.
 */

export const MIN_HZ = 70
export const MAX_HZ = 1100
/** The stretch compared with itself, in seconds: two periods of `MIN_HZ`. */
const WINDOW_SECONDS = 0.029
/** The normalized difference a period must dip under: lower is stricter. */
const THRESHOLD = 0.15

export interface PitchEstimate {
  midi: number
  clarity: number
}

export interface PitchTracker {
  readonly sampleRate: number
  /** Samples each estimate reads from its start. */
  readonly span: number
  /**
   * The pitch at `start` in `samples`, in MIDI notes (fractional), or NaN
   * when no period is clear. `clarity` is 1 for a perfectly periodic
   * stretch and falls towards 0 for noise.
   *
   * Pass a reusable `out` object on hot paths (e.g. an AudioWorklet) to
   * perform zero heap allocations; otherwise a fresh object is returned.
   */
  readonly estimate: (samples: Float32Array, start: number, out?: PitchEstimate) => PitchEstimate
}

/** MIDI note number of a frequency: A4 (440 Hz) is 69. */
export const hzToMidi = (hz: number): number => 69 + 12 * Math.log2(hz / 440)

/** The frequency of a MIDI note number: 69 is A4 (440 Hz). */
export const midiToHz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12)

export const makePitchTracker = (sampleRate: number): PitchTracker => {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`sampleRate must be a positive finite number, got ${sampleRate}`)
  }
  const window = Math.round(WINDOW_SECONDS * sampleRate)
  const minLag = Math.max(2, Math.floor(sampleRate / MAX_HZ))
  const maxLag = Math.ceil(sampleRate / MIN_HZ)
  // Doubles, because the running sum of the differences grows large.
  const normalized = new Float64Array(maxLag + 2)

  const write = (out: PitchEstimate | undefined, midi: number, clarity: number): PitchEstimate => {
    if (out !== undefined) {
      out.midi = midi
      out.clarity = clarity
      return out
    }
    return { midi, clarity }
  }

  const estimate = (samples: Float32Array, start: number, out?: PitchEstimate): PitchEstimate => {
    if (!(start >= 0) || start + window + maxLag + 1 > samples.length) {
      return write(out, Number.NaN, 0)
    }
    let running = 0
    normalized[0] = 1
    for (let lag = 1; lag <= maxLag + 1; lag++) {
      let sum = 0
      for (let j = 0; j < window; j++) {
        const d = (samples[start + j] ?? 0) - (samples[start + j + lag] ?? 0)
        sum += d * d
      }
      running += sum
      normalized[lag] = running > 0 ? (sum * lag) / running : 1
    }
    // The first dip under the threshold, followed down to its bottom.
    let lag = -1
    for (let tau = minLag; tau <= maxLag; tau++) {
      if ((normalized[tau] ?? 1) < THRESHOLD) {
        while (tau + 1 <= maxLag && (normalized[tau + 1] ?? 1) < (normalized[tau] ?? 1)) {
          tau++
        }
        lag = tau
        break
      }
    }
    if (lag < 0) return write(out, Number.NaN, 0)
    // A parabola through the dip and its neighbors finds the period between samples.
    const before = normalized[lag - 1] ?? 1
    const at = normalized[lag] ?? 1
    const after = normalized[lag + 1] ?? 1
    const curve = before - 2 * at + after
    const shift = curve > 0 ? (before - after) / (2 * curve) : 0
    const period = lag + Math.max(-1, Math.min(1, shift))
    return write(out, hzToMidi(sampleRate / period), Math.max(0, Math.min(1, 1 - at)))
  }

  return { sampleRate, span: window + maxLag + 1, estimate }
}

/**
 * How far a sung pitch is from a note, in semitones, in whichever octave
 * is nearest: 0 to 6. Anyone may sing a part an octave up or down.
 */
export const semitonesOff = (sung: number, note: number): number => {
  const apart = (((sung - note) % 12) + 12) % 12
  return Math.min(apart, 12 - apart)
}

/** `semitonesOff` in cents: 100 to a semitone. */
export const centsOff = (sung: number, note: number): number => 100 * semitonesOff(sung, note)
